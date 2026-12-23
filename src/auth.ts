import { isProjectName, secretName } from "./config";
import { SendwireError } from "./errors";

const MAX_CLOCK_SKEW_S = 300;
// Longer than the 600 s span (now +/- 300 s) in which one timestamp is accepted.
const REPLAY_TTL_S = 660;

export interface Credentials {
	project: string;
	timestamp: string;
	signature: string;
}

const encoder = new TextEncoder();

// One message for every cause, so responses do not reveal which projects exist.
const unauthorized = (logReason: string) =>
	new SendwireError(401, "UNAUTHORIZED", "Missing or invalid credentials.", { logReason });

/** Checks everything that does not need the body, so bad requests fail before it is read. */
export function readCredentials(request: Request): Credentials {
	const project = request.headers.get("X-Sendwire-Project");
	const timestamp = request.headers.get("X-Sendwire-Timestamp") ?? "";
	const signature = request.headers.get("X-Sendwire-Signature") ?? "";
	if (!isProjectName(project)) throw unauthorized("bad_project_name");
	if (!/^\d{1,12}$/.test(timestamp)) throw unauthorized("bad_timestamp");
	// Lower case only: accepting both cases would let a replay use a different KV key.
	if (!/^[0-9a-f]{64}$/.test(signature)) throw unauthorized("bad_signature_format");
	if (Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_CLOCK_SKEW_S) throw unauthorized("expired");
	return { project, timestamp, signature };
}

/** Verifies the HMAC over `timestamp.METHOD.path.sha256(body)` and rejects reused signatures. */
export async function verifySignature(
	request: Request,
	body: ArrayBuffer,
	{ project, timestamp, signature }: Credentials,
	env: Env,
): Promise<void> {
	const secret = (env as unknown as Record<string, unknown>)[secretName(project)];
	const known = typeof secret === "string" && secret !== "";
	const key = await crypto.subtle.importKey(
		"raw",
		// Unknown projects go through the same work, so timing does not single them out.
		encoder.encode(known ? secret : "unknown project"),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	const payload = `${timestamp}.${request.method}.${new URL(request.url).pathname}.${await sha256Hex(body)}`;
	// subtle.verify compares in constant time.
	const valid = await crypto.subtle.verify("HMAC", key, fromHex(signature), encoder.encode(payload));
	if (!known) throw unauthorized("unknown_project");
	if (!valid) throw unauthorized("bad_signature");

	// Best effort: KV is eventually consistent, so a replay that reaches another
	// location within about a minute can get through.
	const replayKey = `replay:${signature}`;
	let seen: string | null = null;
	try {
		seen = await env.VERDICTS.get(replayKey);
		if (seen === null) await env.VERDICTS.put(replayKey, "1", { expirationTtl: REPLAY_TTL_S });
	} catch {
		console.warn(JSON.stringify({ event: "replay_check_unavailable", project }));
	}
	if (seen !== null) throw unauthorized("replayed");
}

export async function sha256Hex(data: ArrayBuffer | string): Promise<string> {
	const bytes = typeof data === "string" ? encoder.encode(data) : data;
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
