# Messaging and hosting: Sendblue ingress, reply adapter, Worker and Queue

Status: mock-tested only. Nothing here has been deployed or sent to a real number. The owner runs the live steps below.

Scope: `src/messaging/` and `wrangler.toml`. The shared contracts, D1 schema, and orchestration belong to the lead.

## Architecture

```
iPhone -> Sendblue shared line -> POST https://<worker>.workers.dev/webhooks/sendblue
            |
            v  (Worker fetch, ack fast)
   1. method POST only
   2. secret header, constant-time compare (SHA-256 both sides)      -> 401 on mismatch
   3. body <= 32 KiB, JSON parse                                     -> 413 / 400
   4. normalize: outbound echo? our line? owner sender? group? text? -> 200 "ignored" (no retry)
   5. receipts: INSERT OR IGNORE by provider message id              -> 200 "duplicate"
   6. Queue send (InboundJob = InboundMessage + truncated flag)      -> 200 "enqueued"
      on enqueue failure: delete receipt, return 500 (provider retries)

Queue consumer (same Worker, `queue` export)
   - skip if receipt done
   - lease claim on receipts (conditional UPDATE; 2-minute lease)
   - "ping" -> reply "pong" via Sendblue send API, action row written BEFORE send
   - other text -> `route` hook (lead's orchestration; not wired yet, see Known gaps)
   - receipt completed, body cleared
```

Modules:

| File | Role |
|---|---|
| `src/messaging/config.ts` | E.164 normalization, fail-closed config loader |
| `src/messaging/security.ts` | Constant-time secret compare, secret header name |
| `src/messaging/sendblue-inbound.ts` | Payload to `InboundMessage` normalizer, 1500 char cap |
| `src/messaging/ingress.ts` | Webhook handler (verify, filter, dedupe, enqueue) |
| `src/messaging/d1-store.ts` | Receipts, leases, and action log over D1 |
| `src/messaging/consumer.ts` | Job processing, ping/pong, action-before-send |
| `src/messaging/sendblue-reply.ts` | `Messenger` implementation for the Sendblue send API |
| `src/messaging/worker.ts` | Worker entry (`fetch` and `queue`) |
| `src/messaging/fixtures/` | Synthetic webhook bodies (555 numbers only) |
| `src/messaging/messaging.test.ts` | Vitest suite (mock fetch, node:sqlite running the real migration) |

## Sendblue facts

Checked against the public docs on 2026-12-19 (fetched during the build):

- Receive webhook: POST with a JSON body. Inbound fields used: `content`, `is_outbound`, `status` (`RECEIVED`), `message_handle`, `date_sent`, `from_number`, `number`, `to_number`, `media_url`, `message_type`, `group_id`.
- Outbound status updates arrive on the same receive webhook with `is_outbound: true`. These are ignored.
- Webhook URLs are account-level. Every line on the account shares them.
- Secrets: the docs say the configured secret is "included in the webhook request headers". The docs say to check it, but the header name is **VERIFIED LIVE (2026-12-20)**: Sendblue sends `sb-signing-secret` (plus an `x-sendblue-signature` header, not used). The webhook must be registered **with a secret**, or no header is sent and every delivery is a 401.
- Retry: Sendblue retries on 5xx up to 3 times and waits 45 seconds. Endpoints must be idempotent. This is why dedupe is keyed by `message_handle`.
- Send API: `POST https://api.sendblue.com/api/send-message`, headers `sb-api-key-id` and `sb-api-secret-key`, body `number`, `from_number`, `content`. `from_number` is **required on free shared-line plans**.
- Free shared-line plans: recipients must be verified contacts. The owner phone must text the shared line once after `sendblue add-contact` (or the dashboard) before replies are routed.
- Error codes: 4001 and 5509 are rate limits. A 400 with `error_code: 429` is a send-time capacity decline, not an HTTP 429.

UNVERIFIED (confirm with a real test before relying on them):

- Exact webhook secret header name (above).
- Send API success body. The adapter treats a 2xx response with `message_handle` and without `status: "ERROR"` as success. Anything else is uncertain.
- Whether the send API honors any idempotency key. The adapter sends an `idempotency-key` header as a hint only. Duplicate prevention relies on the local action log.
- Whether `from_number` may be omitted on this account. The adapter always sends it.

## Shared-line confirmation (do this before deploying)

Before deploying, confirm with Sendblue (dashboard or support) that:

1. The free shared-line plan allows receive webhooks and `POST /api/send-message` from the shared line.
2. The owner's iPhone number is a verified contact and can receive replies from the shared line.
3. No dedicated line is needed. Do not purchase one. The PRD forbids it.

If any of these is not true, stop. Do not deploy. Report back so the design can change.

## Owner setup (live steps; the agent does not run these)

Use placeholders in every command. Do not commit real values.

1. Sendblue: create the free account. Note the shared line number and the API key id and secret. Verify the owner phone as a contact by texting the shared line once.
2. Cloudflare (Workers Free): `npx wrangler d1 create personal-crm`. Copy the returned ID into a local, uncommitted `wrangler.local.toml` (a copy of `wrangler.toml` with the real `database_id`). Add `wrangler.local.toml` to `.gitignore` before you do this.
3. Create the queue: `npx wrangler queues create personal-crm-inbound --config wrangler.local.toml`.
4. Apply migrations: `npx wrangler d1 migrations apply personal-crm --remote --config wrangler.local.toml` (migrations are owned by the lead).
5. Secrets (prompted, never in files):
   ```
   npx wrangler secret put OWNER_PHONE --config wrangler.local.toml
   npx wrangler secret put SENDBLUE_SHARED_LINE --config wrangler.local.toml
   npx wrangler secret put SENDBLUE_WEBHOOK_SECRET --config wrangler.local.toml
   npx wrangler secret put SENDBLUE_API_KEY --config wrangler.local.toml
   npx wrangler secret put SENDBLUE_API_SECRET --config wrangler.local.toml
   ```
   Pick a random webhook secret locally (for example, 32 random bytes, base64) and use the same value in step 6.
6. Register the webhook in the Sendblue dashboard (Developer, Webhooks, type `receive`) or with the API:
   URL `https://personal-crm.<your-subdomain>.workers.dev/webhooks/sendblue`, with the secret from step 5.
7. Deploy only after the owner approves: `npx wrangler deploy --config wrangler.local.toml`.

Local checks that need no keys and no network:

```
npm install
npm test          # vitest, all mocks
npm run typecheck
npx wrangler deploy --dry-run --outdir <scratch-dir>   # validates config and bindings, uploads nothing
```

## First live milestone: ping, then pong

Goal: a real iPhone text gets a deterministic reply with the laptop off, and no model call is involved.

1. Confirm the shared-line checks above and the owner's verified contact status.
2. From the owner iPhone, text `ping` to the shared line.
3. Expect `pong` back in the same thread within a few seconds.
4. Check operational state (no message text): the receipt row for that message is `done` with `body` NULL, and one `actions` row is `succeeded`. Example: `npx wrangler d1 execute personal-crm --remote --config wrangler.local.toml --command "SELECT status, body IS NULL AS body_cleared FROM receipts"`.
5. Replay the same delivery (Sendblue dashboard resend, if available). Expect no second `pong`.

If there is no reply:

- Run `npx wrangler tail --config wrangler.local.toml`. Logs show reason codes only, for example `unapproved_sender`, `wrong_line`, or `outbound_echo`.
- `401` in logs or the Sendblue delivery log means the secret header name or value is wrong. Check that the webhook was registered with a secret (Sendblue sends no secret header otherwise), then the value.
- A `wrong_line` reason means the webhook `to_number` differs from `SENDBLUE_SHARED_LINE`.
- An `unapproved_sender` reason means the owner number in `OWNER_PHONE` does not match `from_number` exactly (E.164, with `+`).

## Rollback

- Stop inbound: remove the webhook URL in the Sendblue dashboard. Nothing is processed without it.
- Stop the Worker: `npx wrangler delete --config wrangler.local.toml` (asks for confirmation), or redeploy a previous version with `npx wrangler rollback`.
- Remove secrets: `npx wrangler secret delete <NAME> --config wrangler.local.toml`.
- Data: receipts hold no body after completion. Drop tables only with explicit owner approval.

## Known gaps

- Non-ping messages have no wired route. The consumer releases them for retry, and Queues will drop them after 5 retries. The lead must wire `ConsumerDeps.route` before go-live.
- Consumer tests use a `node:sqlite` adapter, not a live D1. Behavior is the same for the SQL used, but run one remote smoke test after migrations.
- The Queue consumer uses one lease owner per message id. If a Worker crashes mid-send, the action is marked `uncertain` on the next attempt and not resent. The owner sees no automatic correction.
- No reconciliation for uncertain replies. Sendblue status callbacks (`status_callback`) are not used.
- `x-rate-limit-suggestion` response header is not read.
- Media and group chats are ignored by design. Email-origin iMessages are ignored because only E.164 senders are allowed.
- Workers Free quotas (requests, D1 reads and writes, Queue operations) are not restated here. Check the linked PRD pages before go-live and record the measured usage.
- `wrangler.local.toml` should be added to `.gitignore` by the lead. This branch does not edit `.gitignore`.

## Live findings (ping -> pong, 2026-12-20)

- A `401` from the Worker with no secret header in the request means the Sendblue webhook was registered without a secret.
- A reply `uncertain` with "network or timeout" immediately after a valid delivery was the global `fetch` being called as an object method (Workers throws `Illegal invocation`). Always wrap it: `(input, init) => fetch(input, init)`.
- A reply `failed ... HTTP 401` means the Sendblue API key or secret is wrong (check they are not swapped).
