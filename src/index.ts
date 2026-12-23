import { WorkerEntrypoint } from "cloudflare:workers";
import { readCredentials, verifySignature } from "./auth";
import { isProjectName, MAX_BODY_BYTES } from "./config";
import { invalid, SendwireError, type SendResult } from "./errors";
import type { MessageInput } from "./normalize";
import { handle, sendMail } from "./send";

export type { SendError, SendResult } from "./errors";
export type { MessageInput } from "./normalize";

/**
 * RPC entry point for Workers in the same account.
 * The caller's service binding sets `props.project`. Only someone who can deploy Workers
 * in this account can set props, so no secret is needed:
 * https://developers.cloudflare.com/workers/runtime-apis/context/#props
 */
export class Sendwire extends WorkerEntrypoint<Env, { project?: string }> {
	/** Resolves for expected failures too. Check `ok` on the result. */
	async send(message: MessageInput): Promise<SendResult> {
		const { result } = await handle("rpc", (log) => {
			const project = this.ctx.props?.project;
			if (!isProjectName(project)) {
				throw new SendwireError(401, "UNAUTHORIZED", "Set props.project on the service binding.", {
					logReason: "bad_props",
				});
			}
			log.project = project;
			return sendMail(project, message, this.env, this.ctx, log);
		});
		return result;
	}
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (request.method === "GET" && pathname === "/health") return Response.json({ ok: true });
		if (request.method !== "POST" || pathname !== "/v1/send") {
			return Response.json(new SendwireError(404, "NOT_FOUND", "Not found.").toResult(), { status: 404 });
		}

		const { status, retryAfter, result } = await handle("http", async (log) => {
			const credentials = readCredentials(request);
			const body = await readBody(request);
			await verifySignature(request, body, credentials, env);
			log.project = credentials.project;
			return sendMail(credentials.project, parseJson(body), env, ctx, log);
		});
		return Response.json(result, {
			status,
			headers: retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) },
		});
	},
} satisfies ExportedHandler<Env>;

/** Reads the body, giving up as soon as it passes the limit. */
async function readBody(request: Request): Promise<ArrayBuffer> {
	const tooLarge = () => new SendwireError(413, "PAYLOAD_TOO_LARGE", "The request body is over 26 MiB.");
	if (Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES) throw tooLarge();
	if (!request.body) return new ArrayBuffer(0);

	// Content-Length can be absent, so the bytes are counted as well.
	let size = 0;
	const counter = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			size += chunk.byteLength;
			if (size > MAX_BODY_BYTES) controller.error(tooLarge());
			else controller.enqueue(chunk);
		},
	});
	try {
		return await new Response(request.body.pipeThrough(counter)).arrayBuffer();
	} catch (error) {
		throw size > MAX_BODY_BYTES ? tooLarge() : error;
	}
}

function parseJson(body: ArrayBuffer): unknown {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
	} catch {
		throw invalid("The body is not valid JSON.", "INVALID_JSON");
	}
}
