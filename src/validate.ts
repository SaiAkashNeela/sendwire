import { createValidator, dohResolver, parseList, withCache } from "@isan3/checkemail/dist/edge";
import consumerTxt from "@isan3/checkemail/data/consumer_domains.txt";
import disposableTxt from "@isan3/checkemail/data/disposable.txt";
import roleTxt from "@isan3/checkemail/data/role_based.txt";
import { sha256Hex } from "./auth";
import type { ValidationMode } from "./config";
import type { RejectedRecipient, RejectReason } from "./errors";
import { isPlainAddress, type Recipient } from "./normalize";

const TIMEOUT_MS = 3000;
// checkemail scores a plain mailbox 90 and a confirmed alias (user+tag@) 65.
const MIN_SCORE = 65;
const POSITIVE_TTL_S = 30 * 24 * 60 * 60;
// Short, because checkemail cannot tell some DNS failures from a missing domain.
const NEGATIVE_TTL_S = 60 * 60;

/** The only thing stored per address, under a hash of the address. */
interface Verdict {
	status: string;
	score: number;
}

export interface ValidationSummary {
	checked: number;
	cached: number;
	rejected: number;
	not_checked: number;
}

const lists = {
	disposable: parseList(disposableTxt),
	role: parseList(roleTxt),
	consumer: parseList(consumerTxt),
};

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
	const verdicts = new Map<string, Verdict>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, TIMEOUT_MS);
	});

	const work = async () => {
		const keys = new Map<string, string>();
		for (const email of emails) {
			if (isPlainAddress(email)) keys.set(email, `verdict:${await sha256Hex(email)}`);
			else verdicts.set(email, { status: "INVALID_FORMAT", score: 0 });
		}
		if (keys.size === 0) return;
		const cached = await readCache([...keys.values()], env);
		const check = newChecker();
		await Promise.all(
			[...keys].map(async ([email, key]) => {
				const hit = cached.get(key);
				if (hit) {
					summary.cached++;
					verdicts.set(email, hit);
					return;
				}
				const verdict = await check(email).catch(() => null);
				if (!verdict) return;
				verdicts.set(email, verdict);
				const expirationTtl = rejectReason(verdict, "strict") ? NEGATIVE_TTL_S : POSITIVE_TTL_S;
				ctx.waitUntil(env.VERDICTS.put(key, JSON.stringify(verdict), { expirationTtl }).catch(() => {}));
			}),
		);
	};
	// Verdicts that arrived before the deadline still count.
	await Promise.race([work().catch(() => {}), deadline]);
	clearTimeout(timer);

	const rejected: RejectedRecipient[] = [];
	for (const { field, index, email } of recipients) {
		const verdict = verdicts.get(email.toLowerCase());
		if (!verdict) {
			summary.not_checked++;
			continue;
		}
		summary.checked++;
		const reason = rejectReason(verdict, mode);
		if (reason) rejected.push({ field, index, reason });
	}
	summary.rejected = rejected.length;
	return { rejected, summary };
}

function rejectReason({ status, score }: Verdict, mode: "strict" | "basic"): RejectReason | null {
	if (status === "INVALID_FORMAT" || status === "INVALID_DOMAIN" || status === "NO_MX_RECORDS") return status;
	if (mode === "basic") return null;
	if (status === "DISPOSABLE") return status;
	return score < MIN_SCORE ? "LOW_CONFIDENCE" : null;
}

/**
 * One checker per request. withCache shares in-flight lookups between callers, and in
 * Workers a promise must not outlive the request that started it: a lookup cut off when
 * its request ends would stay pending for every later request in the isolate.
 */
function newChecker() {
	const dns = withCache(dohResolver);
	return async (email: string): Promise<Verdict | null> => {
		let lookupFailed = false;
		const resolver = {
			...dns,
			resolveMx: (domain: string) =>
				dns.resolveMx(domain).catch((error: unknown) => {
					lookupFailed = true;
					throw error;
				}),
		};
		const { confidence } = await createValidator({ resolver, lists })(email);
		// checkemail reports an unreachable resolver as INVALID_DOMAIN. That is not a verdict.
		return lookupFailed ? null : { status: confidence.status, score: confidence.score };
	};
}

async function readCache(keys: string[], env: Env): Promise<Map<string, Verdict | null>> {
	try {
		return await env.VERDICTS.get<Verdict>(keys, "json");
	} catch {
		return new Map();
	}
}
