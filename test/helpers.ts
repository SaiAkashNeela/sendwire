import { env, exports } from "cloudflare:workers";
import { vi } from "vitest";
import { signRequest } from "../clients/node";
import type { SendResult } from "../src/index";

export const URL_SEND = "https://send.example.com/v1/send";
export const KEYS = { "my-app": "test-key-my-app", "billing-service": "test-key-billing-service" };

export const MESSAGE = {
	from: "Acme@mail.example.com",
	to: "jane@good.example",
	subject: "Hello",
	text: "Hi Jane",
};

type Answer = { status: string; score: number };

/** Verdicts the fake checkemail API gives, by domain. Anything else is INVALID_DOMAIN. */
const VERDICTS: Record<string, Answer> = {
	"good.example": { status: "LIKELY", score: 90 },
	"alias.example": { status: "LIKELY", score: 65 },
	"low.example": { status: "LIKELY", score: 64 },
	"web-only.example": { status: "NO_MX_RECORDS", score: 0 },
	"disposable.example": { status: "DISPOSABLE", score: 0 },
};

/** The parts of a live checkemail response that matter here. */
export const answer = ({ status, score }: Answer) =>
	Response.json({ validations: { is_disposable: status === "DISPOSABLE" }, confidence: { score, status } });

/**
 * Replaces outbound fetch with a fake checkemail API, so no test touches the network.
 * `override` can answer for an address itself. Returning undefined gives the usual verdict.
 */
export function stubChecker(
	override: (email: string, signal?: AbortSignal | null) => Response | Promise<Response> | undefined = () => undefined,
) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin + url.pathname !== "https://checkemail.dev/validate") {
			throw new Error(`Unexpected outbound request to ${url.origin}${url.pathname}`);
		}
		const email = url.searchParams.get("email") ?? "";
		const verdict = VERDICTS[email.slice(email.lastIndexOf("@") + 1)] ?? { status: "INVALID_DOMAIN", score: 0 };
		return override(email, init?.signal) ?? answer(verdict);
	});
}

/** Never answers, but gives up when aborted, as a real fetch does. */
export const hang = (signal?: AbortSignal | null) =>
	new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));

export const stubEmail = () => vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "<id@example.com>" });

export async function post(
	body: unknown,
	options: { project?: string; secret?: string; timestamp?: number; headers?: Record<string, string> } = {},
) {
	const { project = "my-app", secret = KEYS["my-app"], timestamp, headers } = options;
	const raw = typeof body === "string" ? body : JSON.stringify(body);
	const signed = await signRequest({ project, secret }, "/v1/send", raw, timestamp);
	return exports.default.fetch(URL_SEND, { method: "POST", body: raw, headers: { ...signed, ...headers } });
}

export const rpc = (project?: string) => exports.Sendwire({ props: { project } });

/** Asserts failure and returns the error, which keeps the tests free of type narrowing. */
export function errorOf(result: SendResult) {
	if (result.ok) throw new Error("Expected a failure");
	return result.error;
}

export const bodyOf = (response: Response) => response.json<SendResult>();

export const now = () => Math.floor(Date.now() / 1000);
