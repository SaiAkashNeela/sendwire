import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signRequest } from "../clients/node";
import { MAX_BODY_BYTES } from "../src/config";
import * as entry from "../src/index";
import { bodyOf, errorOf, KEYS, MESSAGE, now, post, stubChecker, stubEmail, URL_SEND } from "./helpers";

let send: ReturnType<typeof stubEmail>;
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	stubChecker();
	send = stubEmail();
	log = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const lastLog = () => JSON.parse(String(log.mock.calls.at(-1)?.[0]));

describe("authentication", () => {
	it("accepts a correctly signed request", async () => {
		const response = await post(MESSAGE);
		expect(response.status).toBe(200);
		expect(await bodyOf(response)).toEqual({ ok: true, messageId: "<id@example.com>" });
		expect(send).toHaveBeenCalledOnce();
	});

	it.each([
		["wrong secret", { secret: "wrong" }, "bad_signature"],
		["another project's secret", { secret: KEYS["billing-service"] }, "bad_signature"],
		["unknown project", { project: "nobody" }, "unknown_project"],
		["project with an empty secret", { project: "empty", secret: "x" }, "unknown_project"],
		["the internal placeholder key", { project: "nobody", secret: "unknown project" }, "unknown_project"],
		["alias of a project name", { project: "my_app" }, "bad_project_name"],
		["expired timestamp", { timestamp: now() - 301 }, "expired"],
		["future timestamp", { timestamp: now() + 310 }, "expired"],
		["missing signature", { headers: { "X-Sendwire-Signature": "" } }, "bad_signature_format"],
		["tampered timestamp", { headers: { "X-Sendwire-Timestamp": String(now() - 10) } }, "bad_signature"],
	])("rejects %s with the same 401", async (_name, options, reason) => {
		const response = await post({ ...MESSAGE, subject: _name }, options);
		expect(response.status).toBe(401);
		expect(await bodyOf(response)).toEqual({
			ok: false,
			error: { code: "UNAUTHORIZED", message: "Missing or invalid credentials.", retryable: false },
		});
		expect(lastLog().reason).toBe(reason);
		expect(send).not.toHaveBeenCalled();
	});

	it("rejects a body that does not match the signature", async () => {
		const headers = await signRequest({ project: "my-app", secret: KEYS["my-app"] }, "/v1/send", "{}");
		const response = await exports.default.fetch(URL_SEND, { method: "POST", headers, body: JSON.stringify(MESSAGE) });
		expect(response.status).toBe(401);
	});

	it("rejects a replayed request, in either letter case", async () => {
		const message = { ...MESSAGE, subject: "replay" };
		const timestamp = now();
		expect((await post(message, { timestamp })).status).toBe(200);
		expect((await post(message, { timestamp })).status).toBe(401);
		expect(lastLog().reason).toBe("replayed");

		const signed = await signRequest(
			{ project: "my-app", secret: KEYS["my-app"] }, "/v1/send", JSON.stringify(message), timestamp,
		);
		const upper = { "X-Sendwire-Signature": signed["X-Sendwire-Signature"]!.toUpperCase() };
		expect((await post(message, { timestamp, headers: upper })).status).toBe(401);
		expect(send).toHaveBeenCalledOnce();
	});
});

describe("routing and body", () => {
	it("answers the health check without credentials", async () => {
		const response = await exports.default.fetch("https://send.example.com/health");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
	});

	it.each([
		["GET", "/v1/send"],
		["POST", "/health"],
		["GET", "/"],
		["POST", "/v1/send/"],
		["OPTIONS", "/v1/send"],
	])("returns 404 for %s %s", async (method, path) => {
		const response = await exports.default.fetch(`https://send.example.com${path}`, { method });
		expect(response.status).toBe(404);
		expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
	});

	it("rejects an oversized declared body with 413", async () => {
		const response = await post("x".repeat(MAX_BODY_BYTES + 1));
		expect(response.status).toBe(413);
		expect(errorOf(await bodyOf(response)).code).toBe("PAYLOAD_TOO_LARGE");
	});

	it("rejects an oversized body that has no Content-Length with 413", async () => {
		const chunk = new Uint8Array(1024 * 1024);
		let sent = 0;
		const body = new ReadableStream({
			pull(controller) {
				if (sent++ > 26) controller.close();
				else controller.enqueue(chunk);
			},
		});
		const headers = await signRequest({ project: "my-app", secret: KEYS["my-app"] }, "/v1/send", "");
		const response = await exports.default.fetch(new Request(URL_SEND, { method: "POST", headers, body }));
		expect(response.status).toBe(413);
	});

	it("rejects invalid JSON with 400", async () => {
		const response = await post("{nope");
		expect(response.status).toBe(400);
		expect(errorOf(await bodyOf(response)).code).toBe("INVALID_JSON");
	});
});

describe("policy", () => {
	it("limits a restricted project to its sender domains and their subdomains", async () => {
		const as = { project: "billing-service", secret: KEYS["billing-service"] };
		const from = async (address: string) => (await post({ ...MESSAGE, from: address }, as)).status;
		expect(await from("a@mail.example.com")).toBe(200);
		expect(await from("a@eu.mail.example.com")).toBe(200);
		expect(await from("a@example.com")).toBe(403);
		expect(await from("a@evilmail.example.com")).toBe(403);
		expect(await from("a@mail.example.com.evil.example")).toBe(403);
		expect(await from('"a@mail.example.com"@evil.example')).toBe(400);
	});

	it("returns 422 with positions and reasons, and no addresses", async () => {
		const response = await post({ ...MESSAGE, to: ["jane@good.example", "bob@missing.example"], cc: "x@web-only.example" });
		expect(response.status).toBe(422);
		const text = await response.text();
		expect(JSON.parse(text).error).toMatchObject({
			code: "RECIPIENT_REJECTED",
			retryable: false,
			recipients: [
				{ field: "to", index: 1, reason: "INVALID_DOMAIN" },
				{ field: "cc", index: 0, reason: "NO_MX_RECORDS" },
			],
		});
		expect(text).not.toContain("missing.example");
		expect(send).not.toHaveBeenCalled();
	});

	it("sends Retry-After with a 429 from Email Service", async () => {
		send.mockRejectedValueOnce(Object.assign(new Error("slow down"), { code: "E_RATE_LIMIT_EXCEEDED" }));
		const response = await post({ ...MESSAGE, subject: "cf limit" });
		expect(response.status).toBe(429);
		expect(response.headers.get("Retry-After")).toBe("60");
	});
});

it("exports only handlers and classes, or the Workers runtime refuses to start", () => {
	expect(Object.keys(entry).sort()).toEqual(["Sendwire", "default"]);
});

it("logs one line without addresses, subject or body", async () => {
	log.mockClear();
	await post({ ...MESSAGE, subject: "secret subject", text: "secret body" });
	expect(log).toHaveBeenCalledOnce();
	expect(lastLog()).toMatchObject({
		via: "http", project: "my-app", fromDomain: "mail.example.com", recipients: 1, status: 200, code: "OK",
	});
	expect(String(log.mock.calls[0]?.[0])).not.toMatch(/jane|good\.example|secret/);
});
