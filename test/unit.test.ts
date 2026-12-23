import { describe, expect, it } from "vitest";
import { projectPolicy } from "../src/config";
import { fromCloudflare, SendwireError } from "../src/errors";
import { normalize } from "../src/normalize";
import { MESSAGE } from "./helpers";

const failure = (input: unknown) => {
	try {
		normalize(input);
	} catch (error) {
		if (error instanceof SendwireError) return `${error.status} ${error.code}`;
		throw error;
	}
	return "accepted";
};

describe("normalize", () => {
	const expected = {
		from: { email: "orders@mail.example.com", name: "Orders" },
		to: ["a@example.com", { email: "b@example.com", name: "Bea" }],
		cc: ["c@example.com"],
		bcc: ["d@example.com"],
		replyTo: "help@example.com",
		subject: "Order",
		html: "<p>Hi</p>",
		text: "Hi",
		headers: { "X-Case-ID": "1" },
		attachments: [
			{ content: "YQ==", filename: "a.txt", type: "text/plain", disposition: "attachment" },
			{ content: "YQ==", filename: "l.png", type: "image/png", disposition: "inline", contentId: "logo" },
		],
	};

	it("converts the REST API shape", () => {
		const { message, senderDomain, recipients } = normalize({
			from: { address: "orders@mail.example.com", name: "Orders" },
			to: [{ address: "a@example.com", name: null }, { address: "b@example.com", name: "Bea" }],
			cc: "c@example.com",
			bcc: { address: "d@example.com" },
			reply_to: { address: "help@example.com" },
			subject: "Order",
			html: "<p>Hi</p>",
			text: "Hi",
			headers: { "X-Case-ID": "1" },
			attachments: [
				{ content: "YQ==", filename: "a.txt", type: "text/plain", disposition: "attachment" },
				{ content: "YQ==", filename: "l.png", type: "image/png", disposition: "inline", content_id: "logo" },
			],
		});
		expect(message).toEqual(expected);
		expect(senderDomain).toBe("mail.example.com");
		expect(recipients.map((r) => `${r.field}${r.index}`)).toEqual(["to0", "to1", "cc0", "bcc0"]);
	});

	it("keeps the binding shape", () => {
		expect(normalize(expected).message).toEqual(expected);
	});

	it.each([
		["subject", { subject: "Hi\r\nBcc: x@example.com" }],
		["from name", { from: { email: "a@example.com", name: "A\nB" } }],
		["from address", { from: "a@example.com\r\nX: y" }],
		["recipient", { to: "a@example.com\nb@example.com" }],
		["recipient name", { to: { email: "a@example.com", name: "A\rB" } }],
		["replyTo", { replyTo: "a@example.com\n" }],
		["header value", { headers: { "X-A": "1\r\nBcc: x@example.com" } }],
		["header name", { headers: { "X-A\r\nBcc": "1" } }],
		["filename", { attachments: [{ content: "", filename: "a\r\nb", type: "text/plain", disposition: "attachment" }] }],
	])("rejects a line break in %s", (_name, change) => {
		expect(failure({ ...MESSAGE, ...change })).toBe("400 INVALID_MESSAGE");
	});

	it.each([
		["a non-object", null],
		["no recipient", { ...MESSAGE, to: undefined }],
		["empty recipient list", { ...MESSAGE, to: [] }],
		["no body", { ...MESSAGE, text: "" }],
		["no subject", { ...MESSAGE, subject: undefined }],
		["an unknown field", { ...MESSAGE, replyto: "a@example.com" }],
		["a display-name sender string", { ...MESSAGE, from: "Acme <a@example.com>" }],
		["an inline attachment with no id", { ...MESSAGE, attachments: [{ content: "", filename: "a", type: "b", disposition: "inline" }] }],
	])("rejects %s", (_name, input) => {
		expect(failure(input)).toBe("400 INVALID_MESSAGE");
	});

	it("caps recipients at 50 across to, cc and bcc", () => {
		const list = (n: number) => Array.from({ length: n }, (_, i) => `u${i}@example.com`);
		expect(failure({ ...MESSAGE, to: list(25), cc: list(25) })).toBe("accepted");
		expect(failure({ ...MESSAGE, to: list(25), cc: list(25), bcc: "x@example.com" })).toBe("400 E_TOO_MANY_RECIPIENTS");
	});
});

describe("projectPolicy", () => {
	const defaults = { senderDomains: "*", validation: "strict", ratePerMin: 60 };

	it("uses defaults for unlisted projects, including names found on Object.prototype", () => {
		expect(projectPolicy({}, "my-app")).toEqual(defaults);
		expect(projectPolicy({}, "constructor")).toEqual(defaults);
	});

	it.each([
		{ senderDomains: "mail.example.com" },
		{ senderDomains: [""] },
		{ validation: "stict" },
		{ ratePerMin: 0 },
		{ ratePerMin: 6001 },
		{ ratePerMin: "60" },
		{ domains: ["mail.example.com"] },
		"strict",
	])("refuses the entry %j", (entry) => {
		expect(() => projectPolicy({ "my-app": entry }, "my-app")).toThrow(SendwireError);
	});
});

describe("fromCloudflare", () => {
	it.each([
		["E_VALIDATION_ERROR", 400, false],
		["E_FIELD_MISSING", 400, false],
		["E_TOO_MANY_RECIPIENTS", 400, false],
		["E_TOO_MANY_ATTACHMENTS", 400, false],
		["E_SENDER_NOT_VERIFIED", 403, false],
		["E_SENDER_DOMAIN_NOT_AVAILABLE", 403, false],
		["E_SENDER_DOMAIN_NOT_CONFIGURED", 403, false],
		["E_EMAIL_SENDING_NOT_READY", 503, true],
		["E_RECIPIENT_NOT_ALLOWED", 403, false],
		["E_RECIPIENT_PLAN_RESTRICTED", 403, false],
		["E_RECIPIENT_SUPPRESSED", 409, false],
		["E_ACCOUNT_SUSPENDED", 503, false],
		["E_CONTENT_TOO_LARGE", 413, false],
		["E_DELIVERY_FAILED", 502, false],
		["E_RATE_LIMIT_EXCEEDED", 429, true],
		["E_DAILY_LIMIT_EXCEEDED", 429, true],
		["E_INTERNAL_SERVER_ERROR", 502, true],
		["E_HEADER_NOT_ALLOWED", 400, false],
		["E_HEADER_USE_API_FIELD", 400, false],
		["E_HEADER_VALUE_INVALID", 400, false],
		["E_HEADER_VALUE_TOO_LONG", 400, false],
		["E_HEADER_NAME_INVALID", 400, false],
		["E_HEADERS_TOO_LARGE", 400, false],
		["E_HEADERS_TOO_MANY", 400, false],
		["E_ADDED_LATER", 502, false],
	])("maps %s to %i", (code, status, retryable) => {
		const error = fromCloudflare(Object.assign(new Error("message"), { code }));
		expect(error.status).toBe(status);
		expect(error.toResult()).toEqual({ ok: false, error: { code, message: "message", retryable } });
	});

	it("maps errors that have no code", () => {
		expect(fromCloudflare(new TypeError("bad shape"))).toMatchObject({ status: 400, code: "E_VALIDATION_ERROR" });
		expect(fromCloudflare(new Error("boom"))).toMatchObject({ status: 502, code: "SEND_FAILED" });
		expect(fromCloudflare("boom")).toMatchObject({ status: 502, code: "SEND_FAILED" });
	});
});
