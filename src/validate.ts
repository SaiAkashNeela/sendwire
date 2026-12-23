import { version } from "../package.json";
import { sha256Hex } from "./auth";
import { isObject, type ValidationMode } from "./config";
import type { RejectedRecipient, RejectReason } from "./errors";
import { isPlainAddress, type Recipient } from "./normalize";

const HOSTED_ENDPOINT = "https://checkemail.dev/validate";
const USER_AGENT = `sendwire/${version} (+https://github.com/SaiAkashNeela/sendwire)`;
/** Covers the whole step: the cache read and every API call. */
const TIMEOUT_MS = 3000;
// checkemail scores a plain mailbox 90 and a confirmed alias (user+tag@) 65.
const MIN_SCORE = 65;
// A domain added to the disposable list reaches cached addresses within a week.
const POSITIVE_TTL_S = 7 * 24 * 60 * 60;
// Short, because checkemail cannot tell some DNS failures from a missing domain.
const NEGATIVE_TTL_S = 60 * 60;

const STATUSES = new Set(["LIKELY", "INVALID_FORMAT", "INVALID_DOMAIN", "NO_MX_RECORDS", "DISPOSABLE"]);

/** The only thing stored per address, under a hash of the address. */
interface Verdict {
	status: string;
	score: number;
}

type NotCheckedReason =
	| "timeout"
	| "network_error"
	| "rate_limited"
	| "http_error"
	| "bad_response"
	| "bad_endpoint"
	| "unknown_status";

export interface ValidationSummary {
	checked: number;
	cached: number;
	rejected: number;
	not_checked: number;
	not_checked_reasons?: Partial<Record<NotCheckedReason, number>>;
}

/**
 * Checks every recipient before anything is sent. Fails open: an address that could
 * not be checked in time counts as `not_checked` and is allowed through.
 */
export async function checkRecipients(
	recipients: Recipient[],
	mode: ValidationMode,
	env: Env,
	ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<{ rejected: RejectedRecipient[]; summary: ValidationSummary }> {
	const summary: ValidationSummary = { checked: 0, cached: 0, rejected: 0, not_checked: 0 };
	if (mode === "off") return { rejected: [], summary: { ...summary, not_checked: recipients.length } };

	const emails = [...new Set(recipients.map((r) => r.email.toLowerCase()))];
	const results = new Map<string, Verdict | NotCheckedReason>();
	const abort = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			resolve();
			abort.abort();
		}, TIMEOUT_MS);
	});

	const work = async () => {
		const keys = new Map<string, string>();
		for (const email of emails) {
			if (isPlainAddress(email)) keys.set(email, await cacheKey(email));
			else results.set(email, { status: "INVALID_FORMAT", score: 0 });
		}
		if (keys.size === 0) return;
		const cached = await readCache([...keys.values()], env);
		if (abort.signal.aborted) return;
		await Promise.all(
			[...keys].map(async ([email, key]) => {
				const hit = cached.get(key);
				if (hit) {
					summary.cached++;
					results.set(email, hit);
					return;
				}
				const result = await askChecker(email, env.CHECKEMAIL_ENDPOINT || HOSTED_ENDPOINT, abort.signal);
				if (abort.signal.aborted) return;
				results.set(email, result);
				if (typeof result === "string") return;
				const expirationTtl = rejectReason(result, "strict") ? NEGATIVE_TTL_S : POSITIVE_TTL_S;
				ctx.waitUntil(env.VERDICTS.put(key, JSON.stringify(result), { expirationTtl }).catch(() => {}));
			}),
		);
	};
	// Answers that arrived before the deadline still count.
	await Promise.race([work(), deadline]);
	clearTimeout(timer);

	const rejected: RejectedRecipient[] = [];
	const reasons: Partial<Record<NotCheckedReason, number>> = {};
	for (const { field, index, email } of recipients) {
		const result = results.get(email.toLowerCase()) ?? "timeout";
		if (typeof result === "string") {
			summary.not_checked++;
			reasons[result] = (reasons[result] ?? 0) + 1;
			continue;
		}
		summary.checked++;
		const reason = rejectReason(result, mode);
		if (reason) rejected.push({ field, index, reason });
	}
	summary.rejected = rejected.length;
	if (summary.not_checked > 0) summary.not_checked_reasons = reasons;
	return { rejected, summary };
}

function rejectReason({ status, score }: Verdict, mode: "strict" | "basic"): RejectReason | null {
	if (status === "INVALID_FORMAT" || status === "INVALID_DOMAIN" || status === "NO_MX_RECORDS") return status;
	if (mode === "basic") return null;
	if (status === "DISPOSABLE") return status;
	return score < MIN_SCORE ? "LOW_CONFIDENCE" : null;
}

/** Asks the checkemail API about one address. Never throws: a failure comes back as its reason. */
async function askChecker(email: string, endpoint: string, signal: AbortSignal): Promise<Verdict | NotCheckedReason> {
	if (!URL.canParse(endpoint)) return "bad_endpoint";
	const url = new URL(endpoint);
	url.searchParams.set("email", email);

	let response: Response;
	try {
		response = await fetch(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal });
	} catch {
		return "network_error";
	}
	if (!response.ok) {
		// An unread body holds memory until the request ends.
		await response.body?.cancel().catch(() => {});
		return response.status === 429 ? "rate_limited" : "http_error";
	}

	const body: unknown = await response.json().catch(() => null);
	const confidence = isObject(body) ? body.confidence : null;
	if (!isObject(confidence)) return "bad_response";
	const { status, score } = confidence;
	// The pattern also keeps anything address-like out of the warning below.
	if (typeof status !== "string" || !/^[A-Z_]{1,40}$/.test(status) || typeof score !== "number") return "bad_response";
	if (!STATUSES.has(status)) {
		// A status added to checkemail later is no reason to block mail.
		console.warn(JSON.stringify({ event: "unknown_checkemail_status", status }));
		return "unknown_status";
	}
	return { status, score };
}

// "v2" separates these from verdicts cached for 30 days by the first release.
export const cacheKey = async (email: string) => `verdict:v2:${await sha256Hex(email.toLowerCase())}`;

async function readCache(keys: string[], env: Env): Promise<Map<string, Verdict | null>> {
	try {
		return await env.VERDICTS.get<Verdict>(keys, "json");
	} catch {
		return new Map();
	}
}
