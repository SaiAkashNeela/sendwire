import { projectPolicy, RATE_UNITS, senderAllowed } from "./config";
import { fromCloudflare, SendwireError, type SendResult } from "./errors";
import { normalize } from "./normalize";
import { checkRecipients, type ValidationSummary } from "./validate";

export type Via = "rpc" | "http";

export interface Outcome {
	status: number;
	retryAfter?: number;
	result: SendResult;
}

/** What gets logged. Domains and counts only: no addresses, subjects or bodies. */
export interface LogFields {
	project?: string;
	fromDomain?: string;
	recipients?: number;
	validation?: ValidationSummary;
}

/** The one path to the EMAIL binding. RPC and HTTP both end here, already authenticated. */
export async function sendMail(
	project: string,
	input: unknown,
	env: Env,
	ctx: Pick<ExecutionContext, "waitUntil">,
	log: LogFields,
): Promise<string> {
	const policy = projectPolicy(env.PROJECTS, project);

	const delta = Math.ceil(RATE_UNITS / policy.ratePerMin);
	const { success } = await env.RATE_LIMITER.limit({ key: project, delta });
	if (!success) {
		throw new SendwireError(429, "RATE_LIMITED", "Too many requests for this project.", {
			retryable: true,
			retryAfter: 60,
		});
	}

	const { message, senderDomain, recipients } = normalize(input);
	log.fromDomain = senderDomain;
	log.recipients = recipients.length;
	if (!senderAllowed(senderDomain, policy.senderDomains)) {
		throw new SendwireError(403, "SENDER_NOT_ALLOWED", "This project may not send from that domain.");
	}

	const { rejected, summary } = await checkRecipients(recipients, policy.validation, env, ctx);
	log.validation = summary;
	if (rejected.length > 0) {
		throw new SendwireError(422, "RECIPIENT_REJECTED", "Some recipients failed validation. Nothing was sent.", {
			recipients: rejected,
		});
	}

	try {
		return (await env.EMAIL.send(message)).messageId;
	} catch (error) {
		throw fromCloudflare(error);
	}
}

/** Runs one request, turns any failure into a result and writes one log line. */
export async function handle(via: Via, run: (log: LogFields) => Promise<string>): Promise<Outcome> {
	const started = Date.now();
	const log: LogFields = {};
	let outcome: Outcome;
	let logReason: string | undefined;
	try {
		outcome = { status: 200, result: { ok: true, messageId: await run(log) } };
	} catch (error) {
		const known =
			error instanceof SendwireError
				? error
				: new SendwireError(500, "INTERNAL_ERROR", "Unexpected error.", {
						// The message may quote input, so only the error type is logged.
						logReason: error instanceof Error ? error.name : typeof error,
					});
		logReason = known.options.logReason;
		outcome = { status: known.status, retryAfter: known.options.retryAfter, result: known.toResult() };
	}

	const { status, result } = outcome;
	const line = JSON.stringify({
		event: "send",
		via,
		...log,
		status,
		code: result.ok ? "OK" : result.error.code,
		reason: logReason,
		messageId: result.ok ? result.messageId : undefined,
		ms: Date.now() - started,
	});
	if (!result.ok && result.error.code === "E_ACCOUNT_SUSPENDED") {
		console.error("ACCOUNT SUSPENDED: Email Service has paused sending for this account.", line);
	} else if (status >= 500) console.error(line);
	else console.log(line);
	return outcome;
}
