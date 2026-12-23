# sendwire

One Cloudflare Worker that sends transactional email for all your Email Service domains, with address validation, per-app keys and rate limits.

Apps send through it in one of two ways:

- **Workers in the same account** call `env.SENDWIRE.send(message)` over a service binding.
- **Everything else** calls `POST /v1/send` with an HMAC signature.

## Why

- **One binding, every domain.** A `send_email` binding without sender restrictions can send from any domain onboarded to Email Service in the account. Domains you onboard later work without a config change or a deploy.
- **No API token to leak.** The Email Service REST API needs a Cloudflare API token in each backend. Here, a backend holds a signing key that can only send email through this Worker, as one project.
- **Limits per app.** Each project has its own key, rate limit and, if you want, its own list of allowed sender domains.
- **Fewer hard bounces.** Recipients are checked before sending. Addresses with bad syntax, a missing domain, no mail server or a disposable domain never reach Email Service.

## How it works

```
Worker ── service binding (props.project) ──┐
                                            ├─▶ policy ─▶ rate limit ─▶ normalize ─▶ sender check ─▶ validate ─▶ env.EMAIL.send()
Backend ── POST /v1/send (HMAC) ────────────┘
```

| File | Purpose |
| --- | --- |
| `src/index.ts` | RPC class `Sendwire`, HTTP routes |
| `src/auth.ts` | HMAC check, clock window, replay check |
| `src/config.ts` | Project names, `PROJECTS` policy, limits |
| `src/normalize.ts` | Turns both accepted message shapes into the binding's shape |
| `src/validate.ts` | Recipient checks through the checkemail API, and the verdict cache |
| `src/send.ts` | The send pipeline and logging |
| `src/errors.ts` | Error results and Email Service error mapping |
| `clients/node.ts` | HTTP client to copy into your backend |

## Setup

You need Node 22.19 or later and at least one [domain onboarded to Email Service](https://developers.cloudflare.com/email-service/configuration/domains/). On the Workers Free plan, Email Service only sends to verified destination addresses.

```sh
npm install
npx wrangler login
npx wrangler kv namespace create VERDICTS   # put the id in wrangler.jsonc
npm run deploy
```

`wrangler.jsonc` has two values to check, both marked `REPLACE_AT_DEPLOY`: the KV namespace id, and the rate limit `namespace_id` if another Worker in your account already uses `1001`.

Keep deployment-specific values (KV id, hostname, `PROJECTS`) in a copy named `wrangler.local.jsonc`, which is gitignored, and deploy with `npx wrangler deploy -c wrangler.local.jsonc`. That keeps your account details out of a public fork.

Recipient addresses are checked by a hosted API, [checkemail.dev](https://checkemail.dev), unless you point `CHECKEMAIL_ENDPOINT` at your own copy. See [Recipient validation](#recipient-validation).

The Worker has no public URL by default, which is all you need for service bindings. To accept HTTP calls, uncomment `routes` in `wrangler.jsonc` and set your hostname.

## Adding a project

A project is one app that sends email. Names use lower-case letters, digits and single hyphens, such as `my-app`.

**Called over a service binding:** nothing to do here. The caller's binding names the project.

**Called over HTTP:** add a key. The secret name is `SENDWIRE_KEY_` plus the project name in upper case, with `-` as `_`. No code change is needed.

```sh
openssl rand -hex 32                               # generate a key
npx wrangler secret put SENDWIRE_KEY_MY_APP        # paste it
```

To revoke a project's HTTP access, run `npx wrangler secret delete SENDWIRE_KEY_MY_APP`.

**Optional policy:** add an entry to `PROJECTS` in `wrangler.jsonc` and deploy.

```jsonc
"PROJECTS": {
  "my-app": {
    "senderDomains": ["mail.example.com"],
    "validation": "basic",
    "ratePerMin": 120
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `senderDomains` | `"*"` | Domains the project may send from. Each entry also covers its subdomains. |
| `validation` | `"strict"` | `strict`, `basic` or `off`. See below. |
| `ratePerMin` | `60` | Requests per minute, from 1 to 6000. High values that do not divide 6000 round down. |

An entry with an unknown key or a bad value fails with `CONFIG_ERROR`. It does not fall back to the defaults.

## Sending from a Worker

In the calling Worker's `wrangler.jsonc`:

```jsonc
"services": [
  {
    "binding": "SENDWIRE",
    "service": "sendwire",
    "entrypoint": "Sendwire",
    "props": { "project": "my-app" }
  }
]
```

In its code:

```ts
const result = await env.SENDWIRE.send({
  from: { email: "hello@mail.example.com", name: "Acme" },
  to: "jane@example.org",
  subject: "Welcome",
  html: "<p>Thanks for signing up.</p>",
  text: "Thanks for signing up.",
});
if (!result.ok) console.error(result.error.code);
```

`send()` returns a result for expected failures and does not throw, so check `ok`. The `props` value comes from the caller's deployed configuration, so only someone who can deploy Workers in the same Cloudflare account can set it. That is why this path needs no key: treat everyone with deploy access to the account as trusted.

## Sending from any other backend

Copy [`clients/node.ts`](clients/node.ts) into your project. It has no dependencies and runs on Node 20+, Bun and Deno.

```ts
import { createSendwire } from "./sendwire";

const send = createSendwire({
  url: "https://send.example.com",
  project: "my-app",
  secret: process.env.SENDWIRE_KEY!,
});

const result = await send({
  from: "hello@mail.example.com",
  to: "jane@example.org",
  subject: "Welcome",
  text: "Thanks for signing up.",
});
```

### Signing

| Header | Value |
| --- | --- |
| `X-Sendwire-Project` | Project name |
| `X-Sendwire-Timestamp` | Unix time in seconds, within 300 s of the server |
| `X-Sendwire-Signature` | Lower-case hex HMAC-SHA256 of `{timestamp}.POST./v1/send.{hex SHA-256 of the body}` |

Each signature works once. Sign again for every retry. Two identical bodies signed in the same second produce the same signature, so the second one is rejected.

The same request with curl and openssl:

```sh
KEY='your signing key'
BODY='{"from":"hello@mail.example.com","to":"jane@example.org","subject":"Test","text":"Hello"}'
TS=$(date +%s)
HASH=$(printf '%s' "$BODY" | openssl dgst -sha256 -hex | sed 's/^.* //')
SIG=$(printf '%s' "$TS.POST./v1/send.$HASH" | openssl dgst -sha256 -hmac "$KEY" -hex | sed 's/^.* //')

curl https://send.example.com/v1/send \
  -H 'Content-Type: application/json' \
  -H 'X-Sendwire-Project: my-app' \
  -H "X-Sendwire-Timestamp: $TS" \
  -H "X-Sendwire-Signature: $SIG" \
  --data-binary "$BODY"
```

Use a real recipient domain when you test. `example.com` publishes a record saying it accepts no mail, so validation rejects it.

`GET /health` returns `{"ok":true}`. Every other path returns 404.

### Moving from the Cloudflare REST API

1. Change the URL from `https://api.cloudflare.com/client/v4/accounts/{account_id}/email/sending/send` to `https://send.example.com/v1/send`.
2. Replace the `Authorization` header with the three signature headers.
3. Leave the JSON payload as it is. `reply_to`, `{ "address", "name" }` and `content_id` all work.
4. Update response handling. sendwire returns `{ ok, messageId }`. The binding does not report the per-recipient `delivered`, `queued` and `permanent_bounces` lists.

## Message fields

| Field | Notes |
| --- | --- |
| `from` | Required. An address, or `{ email, name }`, or `{ address, name }`. |
| `to`, `cc`, `bcc` | One or a list, in the same forms. At least 1 and at most 50 in total. |
| `subject` | Required. |
| `html`, `text` | At least one. |
| `replyTo` or `reply_to` | One address. |
| `attachments` | `{ content, filename, type, disposition }`, plus `contentId` or `content_id` when `disposition` is `inline`. `content` is base64, or binary over RPC. |
| `headers` | Email Service accepts `X-` headers and [an allowlist](https://developers.cloudflare.com/email-service/reference/headers/). |

Unknown fields are rejected. So are line breaks in the subject, names, addresses, headers and filenames.

## Recipient validation

Before sending, the Worker asks the [checkemail](https://github.com/SaiAkashNeela/checkemail) API about each recipient. The API checks syntax, DNS and a list of disposable domains. It never contacts the recipient's mail server, so it cannot tell whether a mailbox exists.

| Mode | Rejects |
| --- | --- |
| `strict` | `INVALID_FORMAT`, `INVALID_DOMAIN`, `NO_MX_RECORDS`, `DISPOSABLE`, and `LOW_CONFIDENCE` (score below 65) |
| `basic` | `INVALID_FORMAT`, `INVALID_DOMAIN`, `NO_MX_RECORDS` |
| `off` | Nothing |

- One bad recipient rejects the whole message with `422`. Nothing is sent.
- Plus-addresses (`jane+news@`) and role addresses (`support@`) pass.
- Verdicts are cached in KV, 7 days for good ones and 1 hour for bad ones, so a newly listed disposable domain is caught within a week. The key is a SHA-256 hash of the address and the value holds only a status and a score. An unsalted hash can be confirmed by someone who already has the address, so treat the namespace as private.

### When the API does not answer

All recipients are checked in parallel, with 3 seconds for the whole step. An address with no usable answer by then is sent to anyway, and the log counts it under `not_checked` with a reason. Answers that did arrive still apply.

| Reason | Cause |
| --- | --- |
| `timeout` | No answer within 3 seconds |
| `network_error` | The API could not be reached |
| `rate_limited` | HTTP 429 |
| `http_error` | Any other HTTP error |
| `bad_response` | The reply was not the expected JSON |
| `unknown_status` | A status this version does not know. Also logged as a warning. |
| `bad_endpoint` | `CHECKEMAIL_ENDPOINT` is not a valid URL |

These results are not cached, so the next send tries again.

### Hosted or self-hosted

`CHECKEMAIL_ENDPOINT` in `wrangler.jsonc` defaults to the hosted API, `https://checkemail.dev/validate`. It needs no key.

- **Rate limit.** The hosted API allows about 100 requests per minute per client IP, and each uncached recipient is one request. Cloudflare gives [every Worker that calls another zone the same client IP](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip-in-worker-subrequests), so you may share that allowance with other people's Workers. Over the limit, messages go out unchecked.
- **Privacy.** Each uncached recipient address is sent to checkemail.dev, which makes it a processor of your recipients' personal data. It [states](https://github.com/SaiAkashNeela/checkemail#free-hosted-api) that addresses are not stored or logged. Mention it in your privacy documentation if you need to, or self-host.

For high volume, or to keep addresses on your own servers, run the Docker image and point sendwire at it:

```sh
docker run -p 3000:3000 saiakashneela/checkemail
```

```jsonc
"CHECKEMAIL_ENDPOINT": "https://checkemail.example.com/validate"
```

The Worker must be able to reach that URL. The image has no authentication or rate limit and sendwire adds no credentials to the call, so limit who can reach it with a gateway or firewall. Its disposable-domain list is fixed when the image is built, so pull a new image regularly.

To stop sending addresses to any API, set `validation` to `off` for the project.

## Results and errors

```jsonc
{ "ok": true, "messageId": "<...>" }

{
  "ok": false,
  "error": {
    "code": "RECIPIENT_REJECTED",
    "message": "Some recipients failed validation. Nothing was sent.",
    "retryable": false,
    "recipients": [{ "field": "to", "index": 1, "reason": "NO_MX_RECORDS" }]
  }
}
```

Retry only when `retryable` is true, and wait for `Retry-After` when it is present.

| HTTP | Codes |
| --- | --- |
| 400 | `INVALID_JSON`, `INVALID_MESSAGE`, and Email Service validation, recipient count and header errors |
| 401 | `UNAUTHORIZED` (the logs hold the exact reason) |
| 403 | `SENDER_NOT_ALLOWED`, `E_SENDER_*`, `E_RECIPIENT_NOT_ALLOWED`, `E_RECIPIENT_PLAN_RESTRICTED` |
| 404 | `NOT_FOUND` |
| 409 | `E_RECIPIENT_SUPPRESSED`. Never retry. |
| 413 | `PAYLOAD_TOO_LARGE`, `E_CONTENT_TOO_LARGE` |
| 422 | `RECIPIENT_REJECTED` |
| 429 | `RATE_LIMITED`, `E_RATE_LIMIT_EXCEEDED`, `E_DAILY_LIMIT_EXCEEDED` |
| 500 | `CONFIG_ERROR`, `INTERNAL_ERROR` |
| 502 | `E_INTERNAL_SERVER_ERROR` (retryable), `E_DELIVERY_FAILED`, `SEND_FAILED` and unrecognised codes |
| 503 | `E_EMAIL_SENDING_NOT_READY` (retryable), `E_ACCOUNT_SUSPENDED` |

Codes that start with `E_` come from [Email Service](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/#error-codes). `E_SENDER_DOMAIN_NOT_AVAILABLE` usually means the sender domain is not onboarded yet.

## Logs

Each send attempt writes one JSON line to Workers Logs with the project, entry path, sender domain, recipient count, validation counts, result code, message ID and duration. Recipient addresses, subjects and bodies are never logged.

## Limits

- **Rate limits are approximate.** Cloudflare counts them separately in each location, so they contain a runaway app but are not a quota.
- **Replay protection is best effort.** Used signatures are stored in KV, which can take 60 seconds or more to update in other locations. If KV is unavailable, the check is skipped and the signature and clock checks still apply.
- **Message size.** Email Service allows 25 MiB per message. HTTP bodies are capped at 26 MiB, and RPC calls at 32 MiB by the platform. Base64 adds about a third to attachments.
- **Large attachments use memory.** A Worker isolate has 128 MB, shared by concurrent requests, so several messages near the size limit at once can exceed it.
- **DNS failures can look like a bad domain.** checkemail reports a failed DNS lookup as `INVALID_DOMAIN`, so good addresses can be rejected for up to an hour after one.
- **Many recipients at once.** A Worker can have [six requests waiting for a reply](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections) at a time, so a slow API can leave part of a 50-recipient message unchecked. On the Workers Free plan, one invocation is limited to 50 subrequests.
- **Sending quotas** are set by Email Service per account and shared by all projects.

## Development

```sh
npm test            # runs in the Workers runtime, no network
npm run typecheck
npm run build       # dry run, writes dist/
npm run types       # after changing wrangler.jsonc
```

For local use, copy `.dev.vars.example` to `.dev.vars` and run `npm run dev`. Email is simulated locally and not delivered, but recipient validation does call the live checkemail API.

## Next steps

Not included, but useful additions:

- Consume Email Service bounce and complaint events and pass them back to each project.
- Queue messages and retry the ones that fail with a retryable error.

## References

- [Email Sending Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)
- [Email Sending REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/)
- [Specify recipients](https://developers.cloudflare.com/email-service/examples/email-sending/recipients/)
- [Send bindings](https://developers.cloudflare.com/email-service/configuration/send-bindings/)
- [Email headers](https://developers.cloudflare.com/email-service/reference/headers/)
- [Suppression lists](https://developers.cloudflare.com/email-service/concepts/suppressions/)
- [Email Service limits](https://developers.cloudflare.com/email-service/platform/limits/)
- [`ctx.props`](https://developers.cloudflare.com/workers/runtime-apis/context/#props)
- [Service bindings over RPC](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/) and [RPC limits](https://developers.cloudflare.com/workers/runtime-apis/rpc/#limitations)
- [Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [Signing requests](https://developers.cloudflare.com/workers/examples/signing-requests/)
- [How KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/), [reading](https://developers.cloudflare.com/kv/api/read-key-value-pairs/) and [writing](https://developers.cloudflare.com/kv/api/write-key-value-pairs/) keys
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/)
- [Workers Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/)
- [checkemail](https://github.com/SaiAkashNeela/checkemail) and its [hosted API](https://github.com/SaiAkashNeela/checkemail#free-hosted-api)
- [`CF-Connecting-IP` in Worker subrequests](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip-in-worker-subrequests)

## License

[MIT](LICENSE)

Built by [Sai Akash Neela](https://saiakashneela.com).
