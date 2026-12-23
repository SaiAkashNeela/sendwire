import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth";
import type { ValidationMode } from "../src/config";
import { checkRecipients } from "../src/validate";
import { stubDns } from "./helpers";

let dns: ReturnType<typeof stubDns>;
beforeEach(() => {
	dns = stubDns();
});
afterEach(() => vi.restoreAllMocks());

async function check(email: string | string[], mode: ValidationMode = "strict") {
	const ctx = createExecutionContext();
	const recipients = [email].flat().map((address, index) => ({ field: "to" as const, index, email: address }));
	const result = await checkRecipients(recipients, mode, env, ctx);
	await waitOnExecutionContext(ctx);
	return { reasons: result.rejected.map((r) => r.reason), summary: result.summary };
}

describe("modes", () => {
	it.each([
		["jane@good.example", null, null],
		["jane+tag@gmail.com", null, null], // scores exactly 65
		["support@good.example", null, null], // role addresses are allowed
		["not-an-email", "INVALID_FORMAT", "INVALID_FORMAT"],
		["two words@good.example", "INVALID_FORMAT", "INVALID_FORMAT"],
		["x@missing.example", "INVALID_DOMAIN", "INVALID_DOMAIN"],
		["x@web-only.example", "NO_MX_RECORDS", "NO_MX_RECORDS"],
		["x@null-mx.example", "NO_MX_RECORDS", "NO_MX_RECORDS"],
		["x@mailinator.com", "DISPOSABLE", null],
	])("%s: strict %s, basic %s", async (email, strict, basic) => {
		expect((await check(email, "strict")).reasons).toEqual(strict ? [strict] : []);
		expect((await check(email, "basic")).reasons).toEqual(basic ? [basic] : []);
	});

	it("off skips every lookup", async () => {
		expect(await check("x@missing.example", "off")).toEqual({
			reasons: [],
			summary: { checked: 0, cached: 0, rejected: 0, not_checked: 1 },
		});
		expect(dns).not.toHaveBeenCalled();
	});

	it("rejects a cached low score in strict only", async () => {
		const key = `verdict:${await sha256Hex("low@good.example")}`;
		await env.VERDICTS.put(key, JSON.stringify({ status: "LIKELY", score: 64 }));
		expect((await check("low@good.example", "strict")).reasons).toEqual(["LOW_CONFIDENCE"]);
		expect((await check("low@good.example", "basic")).reasons).toEqual([]);
	});
});

describe("failing open", () => {
	it("allows the send when lookups pass the 3 s limit, but keeps finished verdicts", async () => {
		dns.mockRestore();
		stubDns("hang");
		const started = Date.now();
		const { reasons, summary } = await check(["slow@slow.example", "x@mailinator.com"]);
		expect(reasons).toEqual(["DISPOSABLE"]);
		expect(summary).toMatchObject({ not_checked: 1, checked: 1 });
		expect(Date.now() - started).toBeLessThan(4000);
	}, 10_000);

	it("allows the send and caches nothing when DNS is unreachable", async () => {
		dns.mockRestore();
		stubDns("fail");
		expect(await check("a@outage.example")).toMatchObject({ reasons: [], summary: { not_checked: 1 } });
		expect(await env.VERDICTS.get(`verdict:${await sha256Hex("a@outage.example")}`)).toBeNull();
	});

	it("still validates when KV is down", async () => {
		vi.spyOn(env.VERDICTS, "get").mockRejectedValue(new Error("kv down"));
		vi.spyOn(env.VERDICTS, "put").mockRejectedValue(new Error("kv down"));
		expect((await check("b@missing.example")).reasons).toEqual(["INVALID_DOMAIN"]);
	});
});

describe("cache", () => {
	it("stores a hashed key, no address, and reuses the verdict", async () => {
		await check("Cache.Me@good.example");
		const { keys } = await env.VERDICTS.list({ prefix: "verdict:" });
		const key = `verdict:${await sha256Hex("cache.me@good.example")}`;
		expect(keys.map((k) => k.name)).toContain(key);
		expect(await env.VERDICTS.get(key, "json")).toEqual({ status: "LIKELY", score: 90 });

		dns.mockClear();
		expect((await check("cache.me@GOOD.example")).summary).toMatchObject({ cached: 1, checked: 1 });
		expect(dns).not.toHaveBeenCalled();
	});

	it("keeps good verdicts 30 days and bad ones 1 hour", async () => {
		const put = vi.spyOn(env.VERDICTS, "put");
		await check(["ttl@good.example", "ttl@missing.example"]);
		const ttls = put.mock.calls.map(([, , options]) => (options as KVNamespacePutOptions).expirationTtl);
		expect(ttls.sort((a, b) => a! - b!)).toEqual([3600, 2_592_000]);
	});
});
