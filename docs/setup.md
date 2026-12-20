# Setup, live checks, and rollback

Everything below is owner setup. Nothing here is run automatically. Keep integrations pointed at test resources until you authorize live targets.

## Order of work (first live milestone: ping -> pong)

1. **Sendblue** (do this first). Create a free account, register your iPhone as the verified contact, and confirm the shared line is available on your plan. Never buy a dedicated line. Stop if the free shared line is not offered.
2. **Cloudflare** (Workers Free). Create a D1 database and the queue `personal-crm-inbound`. Put the real database ID in an uncommitted `wrangler.local.toml` (gitignored).
   ```bash
   npx wrangler d1 migrations apply personal-crm --remote --config wrangler.local.toml
   ```
3. **Secrets for ping -> pong only**: `OWNER_PHONE`, `SENDBLUE_SHARED_LINE`, `SENDBLUE_WEBHOOK_SECRET`, `SENDBLUE_API_KEY`, `SENDBLUE_API_SECRET` via `npx wrangler secret put NAME --config wrangler.local.toml`.
4. Deploy, register `https://<worker>.workers.dev/webhooks/sendblue` as the Sendblue receive webhook, and text `ping`. Expect `pong` with your laptop off.
5. **Attio, Airtable, Google**: add their secrets (see `.env.example`). Until they are set, any non-ping message replies `Setup is incomplete ... Missing: NAMES` and writes nothing.
6. **AI** stays off. See the spending rules in the README before changing `AI_ENABLED` or `MODEL_TOKENS_LIFETIME`.

### Airtable table

One table named `Follow-ups` with these exact field names: `Action Key` (text), `Attio Contact` (text holding the Attio record ID), `Task` (text), `Due Date` (date), `Status` (single line text or single select that includes `Open`), `Updated At` (text or date-time).

### Google Calendar

Use a designated test calendar first. See [calendar.md](calendar.md) for consent and the Testing-status refresh-token limit. If authorization fails, the reply tells you to reconnect.

## Live smoke tests (all NOT RUN until you complete setup)

| Check | Needs |
|---|---|
| `ping` -> `pong`, laptop off | **PASSED 2026-12-20** (reply action `succeeded`; owner to confirm the pong arrived on the phone) |
| Webhook secret header name matches `sb-signing-secret` | **PASSED 2026-12-20** (real delivery) |
| Attio person match, note, no duplicate on replay | Attio token |
| Airtable upsert, deadline change updates same row | Airtable token and table |
| Calendar create, reschedule same event, no invitations | Google consent |
| One typed-command run end to end | All of the above |
| Model extraction and real token counts | OpenAI key, billing check, `AI_ENABLED=true` |

## Rollback

- Stop all processing: remove the Sendblue webhook URL, or `npx wrangler delete --config wrangler.local.toml`.
- Disable the model only: set `AI_ENABLED=false`. Typed commands keep working.
- Revoke access: delete the Attio, Airtable and Sendblue keys, and revoke the Google grant in your Google account.
- Created data stays in Attio, Airtable and Calendar until you remove it there. This app never deletes records.
- D1 holds operational state only (no message text after completion). Delete the database to clear it.
