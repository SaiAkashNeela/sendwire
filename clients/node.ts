// Client for the sendwire HTTP endpoint. Copy this file into your project.
// Uses only fetch and Web Crypto: Node 20+, Bun and Deno all work.

export type SendwireResult =
	| { ok: true; messageId: string }
	| {
			ok: false;
			error: {
				code: string;
				message: string;
				retryable: boolean;
				recipients?: { field: "to" | "cc" | "bcc"; index: number; reason: string }[];
			};
	  };

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) =>
	Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Returns the three headers that authenticate one request. `body` must be the exact bytes sent. */
export async function signRequest(
	{ project, secret }: { project: string; secret: string },
	path: string,
	body: string,
	timestamp = Math.floor(Date.now() / 1000),
): Promise<Record<string, string>> {
	const bodyHash = hex(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
	const key = await crypto.subtle.importKey(
		"raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
	);
	const payload = encoder.encode(`${timestamp}.POST.${path}.${bodyHash}`);
	return {
		"X-Sendwire-Project": project,
		"X-Sendwire-Timestamp": String(timestamp),
		"X-Sendwire-Signature": hex(await crypto.subtle.sign("HMAC", key, payload)),
	};
}

/** `url` is the origin of your Worker, for example https://send.example.com */
export function createSendwire(options: { url: string; project: string; secret: string }) {
	return async function send(message: Record<string, unknown>): Promise<SendwireResult> {
		const endpoint = new URL("/v1/send", options.url);
		const body = JSON.stringify(message);
		const response = await fetch(endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...(await signRequest(options, endpoint.pathname, body)) },
			body,
			signal: AbortSignal.timeout(30_000),
		});
		return (await response.json()) as SendwireResult;
	};
}
