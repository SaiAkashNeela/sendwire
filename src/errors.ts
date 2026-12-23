export type RejectReason =
	| "INVALID_FORMAT"
	| "INVALID_DOMAIN"
	| "NO_MX_RECORDS"
	| "DISPOSABLE"
	| "LOW_CONFIDENCE";

/** Points at a recipient by position, so the address itself is not echoed. */
export interface RejectedRecipient {
	field: "to" | "cc" | "bcc";
	index: number;
	reason: RejectReason;
}

export interface SendError {
	code: string;
	message: string;
	/** True when the same message can succeed later. False means do not retry. */
	retryable: boolean;
	recipients?: RejectedRecipient[];
}

export type SendResult = { ok: true; messageId: string } | { ok: false; error: SendError };

/** An expected failure. Carries the HTTP status next to the body callers see. */
export class SendwireError extends Error {
	override name = "SendwireError";
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly options: {
			retryable?: boolean;
			retryAfter?: number;
			recipients?: RejectedRecipient[];
			/** Detail for the logs only. Never sent to the caller. */
			logReason?: string;
		} = {},
	) {
		super(message);
	}

	toResult(): SendResult {
		const { retryable = false, recipients } = this.options;
		return {
			ok: false,
			error: { code: this.code, message: this.message, retryable, ...(recipients && { recipients }) },
		};
	}
}

export const invalid = (message: string, code = "INVALID_MESSAGE") => new SendwireError(400, code, message);

// https://developers.cloudflare.com/email-service/api/send-emails/workers-api/#error-codes
// Codes missing here (E_DELIVERY_FAILED and anything new) become a 502 that is not
// marked retryable, because the message may already have been handed over.
const CF_ERRORS: Record<string, { status: number; retryable?: boolean; retryAfter?: number }> = {
	E_VALIDATION_ERROR: { status: 400 },
	E_FIELD_MISSING: { status: 400 },
	E_TOO_MANY_RECIPIENTS: { status: 400 },
	E_TOO_MANY_ATTACHMENTS: { status: 400 },
	E_HEADER_NOT_ALLOWED: { status: 400 },
	E_HEADER_USE_API_FIELD: { status: 400 },
	E_HEADER_VALUE_INVALID: { status: 400 },
	E_HEADER_VALUE_TOO_LONG: { status: 400 },
	E_HEADER_NAME_INVALID: { status: 400 },
	E_HEADERS_TOO_LARGE: { status: 400 },
	E_HEADERS_TOO_MANY: { status: 400 },
	E_CONTENT_TOO_LARGE: { status: 413 },
	E_SENDER_NOT_VERIFIED: { status: 403 },
	E_SENDER_DOMAIN_NOT_AVAILABLE: { status: 403 },
	E_SENDER_DOMAIN_NOT_CONFIGURED: { status: 403 },
	E_RECIPIENT_NOT_ALLOWED: { status: 403 },
	E_RECIPIENT_PLAN_RESTRICTED: { status: 403 },
	E_RECIPIENT_SUPPRESSED: { status: 409 },
	E_RATE_LIMIT_EXCEEDED: { status: 429, retryable: true, retryAfter: 60 },
	E_DAILY_LIMIT_EXCEEDED: { status: 429, retryable: true, retryAfter: 3600 },
	E_EMAIL_SENDING_NOT_READY: { status: 503, retryable: true, retryAfter: 300 },
	E_ACCOUNT_SUSPENDED: { status: 503 },
	E_INTERNAL_SERVER_ERROR: { status: 502, retryable: true },
};

/** Turns whatever `env.EMAIL.send()` threw into a SendwireError. */
export function fromCloudflare(error: unknown): SendwireError {
	const message = error instanceof Error ? error.message : "Email Service returned an unknown error";
	const code = error instanceof Error && "code" in error ? String(error.code) : undefined;
	if (code === undefined) {
		// The binding throws a TypeError without a code when the message shape is wrong.
		return error instanceof TypeError
			? invalid(message, "E_VALIDATION_ERROR")
			: new SendwireError(502, "SEND_FAILED", message);
	}
	const { status, ...options } = Object.hasOwn(CF_ERRORS, code) ? CF_ERRORS[code]! : { status: 502 };
	return new SendwireError(status, code, message, options);
}
