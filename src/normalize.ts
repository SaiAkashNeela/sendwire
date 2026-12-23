import { isObject } from "./config";
import { invalid } from "./errors";

/** An address in either accepted shape: Workers binding (`email`) or REST API (`address`). */
export type AddressInput =
	| string
	| { email: string; name?: string | null }
	| { address: string; name?: string | null };

export interface AttachmentInput {
	/** Base64 string. RPC callers may also pass binary. */
	content: string | ArrayBuffer | ArrayBufferView;
	filename: string;
	type: string;
	disposition: "attachment" | "inline";
	contentId?: string;
	content_id?: string;
}

/** What callers send. Field names from the binding and the REST API both work. */
export interface MessageInput {
	from: AddressInput;
	to?: AddressInput | AddressInput[];
	cc?: AddressInput | AddressInput[];
	bcc?: AddressInput | AddressInput[];
	subject: string;
	html?: string;
	text?: string;
	replyTo?: AddressInput;
	reply_to?: AddressInput;
	attachments?: AttachmentInput[];
	headers?: Record<string, string>;
}

export interface Recipient {
	field: "to" | "cc" | "bcc";
	index: number;
	email: string;
}

export interface NormalizedMessage {
	message: EmailMessageBuilder;
	senderDomain: string;
	recipients: Recipient[];
}

const RECIPIENT_FIELDS = ["to", "cc", "bcc"] as const;
const MAX_RECIPIENTS = 50;

// The REST API rejects unknown fields too, so a typo fails here instead of being dropped.
const FIELDS = new Set([
	...RECIPIENT_FIELDS,
	"from", "subject", "html", "text", "replyTo", "reply_to", "attachments", "headers",
]);

const PLAIN_ADDRESS = /^[^\s@<>()[\]\\,;:"\x00-\x1f\x7f]+@[^\s@<>()[\]\\,;:"\x00-\x1f\x7f]+$/;

/** One "@", no quoting, comments or display name: every parser reads the same domain. */
export const isPlainAddress = (email: string) => PLAIN_ADDRESS.test(email);

export const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1).toLowerCase();

/** Converts caller input to the exact shape `env.EMAIL.send()` documents, or throws a 400. */
export function normalize(input: unknown): NormalizedMessage {
	if (!isObject(input)) throw invalid("The message must be an object.");
	const unknownField = Object.keys(input).find((key) => !FIELDS.has(key));
	if (unknownField !== undefined) throw invalid(`Unknown field: ${singleLine(unknownField, "field name")}`);

	const from = address(input.from, "from");
	const fromEmail = emailOf(from);
	if (!isPlainAddress(fromEmail)) throw invalid("from is not a valid email address.");

	const subject = singleLine(input.subject, "subject");
	const html = optionalString(input.html, "html");
	const text = optionalString(input.text, "text");
	if (!html && !text) throw invalid("Provide html or text.");

	const destinations: Partial<Record<(typeof RECIPIENT_FIELDS)[number], (string | EmailAddress)[]>> = {};
	const recipients: Recipient[] = [];
	for (const field of RECIPIENT_FIELDS) {
		const value = input[field];
		if (value === undefined || value === null) continue;
		const list = (Array.isArray(value) ? value : [value]).map((item, i) => address(item, `${field}[${i}]`));
		if (list.length === 0) continue;
		destinations[field] = list;
		list.forEach((item, index) => recipients.push({ field, index, email: emailOf(item) }));
	}
	if (recipients.length === 0) throw invalid("Provide at least one recipient in to, cc or bcc.");
	if (recipients.length > MAX_RECIPIENTS) {
		throw invalid(`At most ${MAX_RECIPIENTS} recipients across to, cc and bcc.`, "E_TOO_MANY_RECIPIENTS");
	}

	const message = { from, subject, ...destinations } as EmailMessageBuilder;
	if (html) message.html = html;
	if (text) message.text = text;

	const replyTo = input.replyTo ?? input.reply_to;
	if (replyTo !== undefined && replyTo !== null) {
		message.replyTo = address(replyTo, "replyTo");
		if (!isPlainAddress(emailOf(message.replyTo))) throw invalid("replyTo is not a valid email address.");
	}
	if (input.attachments !== undefined && input.attachments !== null) {
		if (!Array.isArray(input.attachments)) throw invalid("attachments must be an array.");
		message.attachments = input.attachments.map(attachment);
	}
	if (input.headers !== undefined && input.headers !== null) message.headers = headers(input.headers);

	return { message, senderDomain: domainOf(fromEmail), recipients };
}

const emailOf = (value: string | EmailAddress) => (typeof value === "string" ? value : value.email);

function address(value: unknown, field: string): string | EmailAddress {
	if (typeof value === "string") return singleLine(value, field);
	if (!isObject(value)) throw invalid(`${field} must be a string or an object with email and name.`);
	const email = singleLine(value.email ?? value.address, field);
	// The binding requires `name` on address objects, so an unnamed one becomes a string.
	if (value.name === undefined || value.name === null || value.name === "") return email;
	return { email, name: singleLine(value.name, `${field} name`) };
}

function attachment(value: unknown, index: number): EmailAttachment {
	const field = `attachments[${index}]`;
	if (!isObject(value)) throw invalid(`${field} must be an object.`);
	const { content, disposition } = value;
	if (typeof content !== "string" && !(content instanceof ArrayBuffer) && !ArrayBuffer.isView(content)) {
		throw invalid(`${field}.content must be a base64 string or binary data.`);
	}
	const base = {
		content,
		filename: singleLine(value.filename, `${field}.filename`),
		type: singleLine(value.type, `${field}.type`),
	};
	if (disposition === "attachment") return { ...base, disposition };
	if (disposition === "inline") {
		return { ...base, disposition, contentId: singleLine(value.contentId ?? value.content_id, `${field}.contentId`) };
	}
	throw invalid(`${field}.disposition must be "attachment" or "inline".`);
}

// Only checks for injection. Email Service owns the header allowlist and size limits.
function headers(value: unknown): Record<string, string> {
	if (!isObject(value)) throw invalid("headers must be an object.");
	return Object.fromEntries(
		Object.entries(value).map(([name, content]) => [
			singleLine(name, "header name"),
			singleLine(content, "header value"),
		]),
	);
}

/** Rejects CR, LF and NUL, which could add headers to the generated message. */
function singleLine(value: unknown, field: string): string {
	if (typeof value !== "string") throw invalid(`${field} must be a string.`);
	if (/[\r\n\0]/.test(value)) throw invalid(`${field} must not contain line breaks.`);
	return value;
}

function optionalString(value: unknown, field: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw invalid(`${field} must be a string.`);
	return value;
}
