import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorOf, hang, MESSAGE, rpc, stubChecker, stubEmail } from "./helpers";

let send: ReturnType<typeof stubEmail>;
let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	stubChecker();
	send = stubEmail();
	vi.spyOn(console, "log").mockImplementation(() => {});
	consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("RPC identity", () => {
	it("takes the project from props", async () => {
		expect(await rpc("rpc-app").send(MESSAGE)).toEqual({ ok: true, messageId: "<id@example.com>" });
	});

	it.each([undefined, "", "Not Valid", "my_app"])("refuses props.project = %j", async (project) => {
		expect(errorOf(await rpc(project).send(MESSAGE)).code).toBe("UNAUTHORIZED");
		expect(send).not.toHaveBeenCalled();
	});

	it("applies the project policy", async () => {
		const result = await rpc("billing-service").send({ ...MESSAGE, from: "a@other.example" });
		expect(errorOf(result).code).toBe("SENDER_NOT_ALLOWED");
	});

	it("passes binary attachments through", async () => {
		const content = new Uint8Array([1, 2, 3]);
		const attachments = [{ content, filename: "a.bin", type: "application/octet-stream", disposition: "attachment" as const }];
		expect((await rpc("rpc-app").send({ ...MESSAGE, attachments })).ok).toBe(true);
		expect(send.mock.calls[0]?.[0]).toMatchObject({ attachments: [{ content }] });
	});

	it("stops on a malformed PROJECTS entry instead of using the defaults", async () => {
		expect(errorOf(await rpc("typo-app").send(MESSAGE)).code).toBe("CONFIG_ERROR");
		expect(send).not.toHaveBeenCalled();
	});
});

it("sends the email when the checker never answers", async () => {
	vi.mocked(fetch).mockRestore();
	stubChecker((_email, signal) => hang(signal));
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	expect((await rpc("rpc-app").send({ ...MESSAGE, to: "late@slow.example" })).ok).toBe(true);
	expect(send).toHaveBeenCalledOnce();
	expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).validation).toMatchObject({
		not_checked: 1, not_checked_reasons: { timeout: 1 },
	});
}, 10_000);

// These use the simulated binding, so they also check that RATE_UNITS matches wrangler.jsonc.
describe("rate limit", () => {
	const allowed = async (project: string, attempts: number) => {
		let count = 0;
		for (let i = 0; i < attempts; i++) {
			const result = await rpc(project).send(MESSAGE);
			if (result.ok) count++;
			else expect(result.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
		}
		return count;
	};

	it("defaults to 60 per minute and counts each project separately", async () => {
		expect(await allowed("limit-app", 65)).toBe(60);
		expect(await allowed("limit-app-2", 1)).toBe(1);
	});

	it("honours ratePerMin", async () => {
		expect(await allowed("slow-app", 8)).toBe(5);
	});
});

describe("Email Service errors", () => {
	it.each([
		["E_VALIDATION_ERROR", false],
		["E_RECIPIENT_SUPPRESSED", false],
		["E_EMAIL_SENDING_NOT_READY", true],
		["E_DELIVERY_FAILED", false],
	])("returns %s as a result, not an exception", async (code, retryable) => {
		send.mockRejectedValueOnce(Object.assign(new Error("from cloudflare"), { code }));
		expect(await rpc("error-app").send(MESSAGE)).toEqual({
			ok: false,
			error: { code, message: "from cloudflare", retryable },
		});
	});

	it("shouts when the account is suspended", async () => {
		send.mockRejectedValueOnce(Object.assign(new Error("paused"), { code: "E_ACCOUNT_SUSPENDED" }));
		await rpc("error-app").send(MESSAGE);
		expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("ACCOUNT SUSPENDED"), expect.any(String));
	});

	it("hides unexpected internal errors", async () => {
		vi.spyOn(env.RATE_LIMITER, "limit").mockRejectedValueOnce(new Error("leaky detail"));
		const error = errorOf(await rpc("error-app").send(MESSAGE));
		expect(error).toEqual({ code: "INTERNAL_ERROR", message: "Unexpected error.", retryable: false });
		expect(JSON.stringify(consoleError.mock.calls)).not.toContain("leaky detail");
	});
});
