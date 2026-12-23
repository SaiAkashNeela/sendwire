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

type Zone = { mx?: string[]; a?: string[] };

/** Domains the fake resolver knows. Anything else is NXDOMAIN. */
const ZONES: Record<string, Zone> = {
	"good.example": { mx: ["10 mx.good.example."] },
	"gmail.com": { mx: ["5 gmail-smtp-in.l.google.com."] },
	"web-only.example": { a: ["192.0.2.1"] },
	"null-mx.example": { mx: ["0 ."], a: ["192.0.2.1"] },
};

/** Replaces outbound fetch with a DNS-over-HTTPS stub, so no test touches the network. */
export function stubDns(behaviour: "answer" | "hang" | "fail" = "answer") {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.hostname !== "cloudflare-dns.com" && url.hostname !== "dns.google") {
			throw new Error(`Unexpected outbound request to ${url.hostname}`);
		}
		if (behaviour === "hang") return new Promise<Response>(() => {});
		if (behaviour === "fail") throw new Error("network down");
		const zone = ZONES[url.searchParams.get("name") ?? ""];
		const type = url.searchParams.get("type");
		const records = type === "MX" ? zone?.mx : type === "A" ? zone?.a : undefined;
		return Response.json({
			Status: zone ? 0 : 3,
			Answer: (records ?? []).map((data) => ({ type: type === "MX" ? 15 : 1, data })),
		});
	});
}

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
