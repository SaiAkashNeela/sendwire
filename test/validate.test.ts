import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { version } from "../package.json";
import type { ValidationMode } from "../src/config";
import { cacheKey, checkRecipients } from "../src/validate";
import { answer, hang, stubChecker } from "./helpers";

let checker: ReturnType<typeof stubChecker>;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	checker = stubChecker();
	warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

/** Swaps the fake API's behaviour for the rest of the test. */
function restub(...args: Parameters<typeof stubChecker>) {
	checker.mockRestore();
	checker = stubChecker(...args);
}

async function check(email: string | string[], mode: ValidationMode = "strict", overrides: Partial<Env> = {}) {
	const ctx = createExecutionContext();
	const recipients = [email].flat().map((address, index) => ({ field: "to" as const, index, email: address }));
	const result = await checkRecipients(recipients, mode, { ...env, ...overrides }, ctx);
	await waitOnExecutionContext(ctx);
	return { reasons: result.rejected.map((r) => r.reason), summary: result.summary };
}

const cached = async (email: string) => env.VERDICTS.get(await cacheKey(email), "json");

describe("modes", () => {
	it.each([
		["jane@good.example", null, null],
		["jane+tag@alias.example", null, null], // scores exactly 65
		["jane@low.example", "LOW_CONFIDENCE", null],
		["not-an-email", "INVALID_FORMAT", "INVALID_FORMAT"],
		["two words@good.example", "INVALID_FORMAT", "INVALID_FORMAT"],
		["x@missing.example", "INVALID_DOMAIN", "INVALID_DOMAIN"],
		["x@web-only.example", "NO_MX_RECORDS", "NO_MX_RECORDS"],
		["x@disposable.example", "DISPOSABLE", null],
	])("%s: strict %s, basic %s", async (email, strict, basic) => {
		expect((await check(email, "strict")).reasons).toEqual(strict ? [strict] : []);
		expect((await check(email, "basic")).reasons).toEqual(basic ? [basic] : []);
	});

	it("off skips every lookup", async () => {
		expect(await check("x@missing.example", "off")).toEqual({
			reasons: [],
			summary: { checked: 0, cached: 0, rejected: 0, not_checked: 1 },
		});
		expect(checker).not.toHaveBeenCalled();
	});
});

describe("the API call", () => {
	it("encodes the address and names sendwire in the User-Agent", async () => {
		await check("jane+a&b=c@good.example");
		const [url, init] = checker.mock.calls[0]!;
		expect(String(url)).toBe("https://checkemail.dev/validate?email=jane%2Ba%26b%3Dc%40good.example");
		expect(new Headers(init?.headers).get("User-Agent")).toBe(
			`sendwire/${version} (+https://github.com/SaiAkashNeela/sendwire)`,
		);
	});

	it("uses CHECKEMAIL_ENDPOINT, and the hosted API when it is not set", async () => {
		checker.mockImplementation(async () => answer({ status: "LIKELY", score: 90 }));
		const endpoint = (value?: string) => ({ CHECKEMAIL_ENDPOINT: value }) as unknown as Partial<Env>;
		await check("a@endpoint.example", "strict", endpoint("https://check.example.com/validate"));
		await check("b@endpoint.example", "strict", endpoint());
		expect(checker.mock.calls.map(([url]) => String(url).split("?")[0])).toEqual([
			"https://check.example.com/validate",
			"https://checkemail.dev/validate",
		]);
	});

	it("does not send malformed addresses to the API", async () => {
		await check(["not-an-email", '"a b"@good.example']);
		expect(checker).not.toHaveBeenCalled();
	});

	it("asks once for an address that is listed twice", async () => {
		expect((await check(["twice@good.example", "Twice@Good.example"])).summary.checked).toBe(2);
		expect(checker).toHaveBeenCalledOnce();
	});
});

describe("failing open", () => {
	const respond = (body: string, status = 200) => () => new Response(body, { status });
	it.each<[string, Parameters<typeof stubChecker>[0], string]>([
		["429", respond('{"error":"Rate limit exceeded"}', 429), "rate_limited"],
		["500", respond('{"error":"Validation failed"}', 500), "http_error"],
		["404", respond("nope", 404), "http_error"],
		["a non-JSON body", respond("<html>hello</html>"), "bad_response"],
		["JSON null", respond("null"), "bad_response"],
		["JSON without a verdict", respond("{}"), "bad_response"],
		["a missing score", respond('{"confidence":{"status":"DISPOSABLE"}}'), "bad_response"],
		["a status that is not a status", respond('{"confidence":{"status":"a@b.example","score":0}}'), "bad_response"],
		["a network error", () => Promise.reject(new TypeError("network down")), "network_error"],
	])("sends unchecked and caches nothing on %s", async (name, override, reason) => {
		restub(override);
		const email = `${name.replace(/\W/g, "-")}@fail.example`;
		expect(await check(email)).toEqual({
			reasons: [],
			summary: { checked: 0, cached: 0, rejected: 0, not_checked: 1, not_checked_reasons: { [reason]: 1 } },
		});
		expect(await cached(email)).toBeNull();
	});

	it("sends unchecked when CHECKEMAIL_ENDPOINT is not a URL", async () => {
		const { reasons, summary } = await check("bad-endpoint@missing.example", "strict", {
			CHECKEMAIL_ENDPOINT: "not a url",
		} as unknown as Partial<Env>);
		expect(reasons).toEqual([]);
		expect(summary.not_checked_reasons).toEqual({ bad_endpoint: 1 });
	});

	it("treats an unknown status as sendable, warns, and does not cache it", async () => {
		restub(() => answer({ status: "GREYLISTED", score: 0 }));
		const { reasons, summary } = await check("jane@new-status.example");
		expect(reasons).toEqual([]);
		expect(summary.not_checked_reasons).toEqual({ unknown_status: 1 });
		expect(String(warn.mock.calls[0]?.[0])).toContain("GREYLISTED");
		expect(JSON.stringify(warn.mock.calls)).not.toContain("jane");
		expect(await cached("jane@new-status.example")).toBeNull();
	});

	it("stops waiting after 3 s and keeps the answers that did arrive", async () => {
		restub((email, signal) => {
			if (email === "headers@slow.example") return hang(signal);
			if (email === "body@slow.example") return new Response(new ReadableStream({ start() {} }));
			return undefined;
		});
		const started = Date.now();
		const { reasons, summary } = await check([
			"headers@slow.example", "x@disposable.example", "jane@good.example", "body@slow.example",
		]);
		const elapsed = Date.now() - started;
		expect(reasons).toEqual(["DISPOSABLE"]);
		expect(summary).toMatchObject({ checked: 2, rejected: 1, not_checked: 2, not_checked_reasons: { timeout: 2 } });
		expect(elapsed).toBeGreaterThanOrEqual(2900);
		expect(elapsed).toBeLessThan(4000);
		expect(await cached("headers@slow.example")).toBeNull();
		expect(await cached("body@slow.example")).toBeNull();
	}, 10_000);

	it("applies the answers it got when only some recipients fail", async () => {
		restub((email) => (email.startsWith("limited") ? new Response("{}", { status: 429 }) : undefined));
		const { reasons, summary } = await check(["limited@good.example", "x@missing.example", "p@good.example"]);
		expect(reasons).toEqual(["INVALID_DOMAIN"]);
		expect(summary).toMatchObject({ checked: 2, not_checked: 1, not_checked_reasons: { rate_limited: 1 } });
	});
});

describe("cache", () => {
	it("skips the API on a hit", async () => {
		await check("hit@good.example");
		expect(checker).toHaveBeenCalledOnce();
		expect((await check("Hit@good.example")).summary).toMatchObject({ checked: 1, cached: 1, not_checked: 0 });
		expect(checker).toHaveBeenCalledOnce();
	});

	it("keeps good verdicts for 7 days and bad ones for 1 hour, without the address", async () => {
		const put = vi.spyOn(env.VERDICTS, "put");
		await check(["ttl@good.example", "ttl@disposable.example", "ttl@low.example"]);
		const ttls = put.mock.calls.map(([, value, options]) => [
			JSON.parse(String(value)),
			(options as KVNamespacePutOptions).expirationTtl,
		]);
		expect(ttls).toHaveLength(3);
		expect(ttls).toEqual(
			expect.arrayContaining([
				[{ status: "LIKELY", score: 90 }, 604_800],
				[{ status: "DISPOSABLE", score: 0 }, 3600],
				[{ status: "LIKELY", score: 64 }, 3600],
			]),
		);
		expect(JSON.stringify(put.mock.calls)).not.toContain("ttl@");
	});

	it("still validates when KV is down", async () => {
		vi.spyOn(env.VERDICTS, "get").mockRejectedValue(new Error("kv down"));
		vi.spyOn(env.VERDICTS, "put").mockRejectedValue(new Error("kv down"));
		expect((await check("b@missing.example")).reasons).toEqual(["INVALID_DOMAIN"]);
	});
});
