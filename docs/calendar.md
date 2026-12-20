# Google Calendar connector

Owner: `src/calendar/`. The connector writes to one configured Google Calendar. It creates an event from a confirmed preview, or moves that same event after a confirmed reschedule. It never sends invitations.

Items marked **UNVERIFIED** come from memory or the PRD and have not been checked against live Google documentation or a live account. Verify them before relying on them.

## What the code does

| Piece | File | Notes |
|---|---|---|
| Stable event IDs | `src/calendar/ids.ts` | `eventIdForAction(actionId)` returns `pcrm` plus base32hex SHA-256 (56 characters). Same action, same ID. |
| Date and time rules | `src/calendar/datetime.ts` | Relative dates, am/pm, DST gap and overlap detection. |
| Preview and questions | `src/calendar/plan.ts` | `planEvent` returns `ready` with preview text, or `needs_date`, `needs_time`, `ambiguous`, or `invalid`. |
| Connector | `src/calendar/google.ts` | `GoogleCalendarConnector` implements `CalendarConnector`. Injected `fetch` and clock. |
| Consent helper | `src/calendar/consent.ts`, `src/calendar/consent-cli.ts` | Builds the consent URL and exchanges a code. Local-only CLI. |

Nothing here calls Google during tests. All tests use mock fetch and synthetic data.

## Google Cloud setup (owner steps)

1. Create or pick a Google Cloud project that you own.
2. Enable the **Google Calendar API** for that project.
3. Configure the OAuth consent screen with user type **External** and publishing status **Testing**. Add your own Google account as a test user.
4. Create an OAuth client. Use a **Web application** client whose redirect URI matches `GOOGLE_OAUTH_REDIRECT_URI`, or a **Desktop** client with a loopback redirect. **UNVERIFIED:** the exact client type and loopback rules for the manual copy flow in this helper; confirm in the Cloud console.
5. Use the narrow events scope only:
   `https://www.googleapis.com/auth/calendar.events`
   Do not request the full `calendar` scope or `calendar.readonly`.
6. Create or choose a dedicated test calendar in the Google account, and share it with that account for write access. Put its calendar ID in `GOOGLE_CALENDAR_ID`. Avoid `primary` while testing.

## Testing status and refresh-token lifetime

- An external app in Google's **Testing** status has refresh tokens that expire after **seven days** for Calendar scopes. The PRD states this. **UNVERIFIED:** confirm the current rule in Google's OAuth refresh-token documentation and the limited-audience app page before depending on the exact lifetime.
- When the token expires or is revoked, the connector returns `failed` with the reconnect message. Re-run the consent helper and update the secret.
- Single-user production use still has to follow Google's personal-use rules for unverified or sensitive-scope apps. **UNVERIFIED:** whether this app needs Google verification or a warning screen for `calendar.events`. Review the current OAuth app verification guidance before moving off Testing. Do not open the app to other users.
- Keep the app in Testing with only your own account as a test user, unless you have reviewed the current rules.

## Secrets

Store these as deployment secrets, never in the repo:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REFRESH_TOKEN`
- `GOOGLE_CALENDAR_ID` (not secret, but still kept out of public fixtures)

`.env.example` contains placeholders only. Local values belong in `.dev.vars`, which is gitignored. Do not paste the refresh token into chat, logs, or commits.

## Consent helper (one-time, and after any reconnect)

The helper is local-only. It does not write files or start a server.

```sh
# 1. Print a consent URL. Set GOOGLE_CLIENT_ID and GOOGLE_OAUTH_REDIRECT_URI first.
npx tsx src/calendar/consent-cli.ts url

# 2. Open the URL, approve with the calendar-owning account, and copy the `code`
#    query parameter from the redirect URL. Codes are single-use and short-lived.

# 3. Exchange the code. Set GOOGLE_CLIENT_SECRET first.
npx tsx src/calendar/consent-cli.ts exchange <code>

# 4. Store the printed refresh token as a secret, then clear your terminal history.
npx wrangler secret put GOOGLE_REFRESH_TOKEN
```

Notes:

- The helper requests `access_type=offline` and `prompt=consent`, so Google issues a refresh token even if you have consented before.
- The manual copy flow prints `state` for your records only. It does not verify the state, because no callback is received. Use it only from your own machine.
- Passing the code on the command line can leave it in shell history. Clear it if your shell records history.
- If Google returns no refresh token, remove the app from your Google account's third-party access list, then repeat step 1.

## Reconnect message

When authorization fails, the connector returns `status: "failed"` with this detail:

> Google Calendar authorization failed or was revoked. Run the consent helper in docs/calendar.md to get a new refresh token, store it as the GOOGLE_REFRESH_TOKEN secret, then retry.

The connector maps these to the reconnect message:

- Token refresh returns `invalid_grant`, `unauthorized_client`, `invalid_client`, or HTTP 400/401.
- A Calendar API call returns 401.
- A Calendar API call returns 403 with `insufficientPermissions`.

## Write behavior and idempotency

Each result is one of:

- `succeeded`: Google confirmed the change. `providerId` is the event ID, and `link` is `htmlLink` when returned.
- `failed`: the change was not applied, and the detail says why. Nothing was written. Includes validation errors, token refresh failures, 400, 404, 410, 429, and rate or quota 403s.
- `uncertain`: Google may or may not have applied the change, for example after a network error or a 5xx. Retrying with the same event ID is safe.

Create and update:

- **create** uses `events.insert` with a caller-supplied `id` (from `eventIdForAction`). The body has `summary`, `start` and `end` as `dateTime` plus `timeZone`, and optionally `location`.
  - A **409** means the event with that ID already exists. The connector calls GET on the event and reports `succeeded` if it is confirmed, so a retry does not look like a failure. A cancelled event with that ID is reported as `failed`, and an event at a different start time is reported as `uncertain` and not overwritten.
- **update** uses `events.patch` on the same event ID and sends only the fields that changed. Changing the time requires both `startIso` and `endIso`.
- Every write sends `sendUpdates=none`. The body never includes `attendees`. The test suite checks this, including when an extra field is passed in.

Date and time rules are in `src/calendar/datetime.ts` and `src/calendar/plan.ts`:

- "today", "tomorrow", and weekday names resolve from the message timestamp in `TIMEZONE` (default `America/Los_Angeles`).
- A weekday that is today, and "next <weekday>", return `ambiguous` with both candidate dates.
- A bare hour from 1 to 12 without am or pm returns `ambiguous`. Explicit am or pm, or a zero-padded or 13-23 hour, resolves.
- A message that names another zone returns `ambiguous` so the owner can confirm.
- A local time that does not exist (spring-forward gap) returns `needs_time`. A local time that occurs twice (fall-back overlap) returns `ambiguous` with both offsets.
- The end time is start plus the duration in elapsed minutes, so it stays correct across DST changes.
- Durations default from Config: call 30, dinner 90, other 60. The preview says which default was used.
- Past times return `invalid`.

Preview example (synthetic):

```
Dinner with Maya
When: Thursday, January 7, 2027, 7:00 PM to 8:30 PM
Time zone: America/Los_Angeles (PST)
Duration: 90 min (default for dinner)
Location: Tamarine
```

## UNVERIFIED API details

These need a check against live Google docs and a test calendar before go-live:

1. `events.insert` with a caller-supplied `id` returns **409** on a duplicate ID.
2. A deleted event's ID is held as a tombstone, and GET on it returns 200 with `status: "cancelled"`. The connector assumes this.
3. The `sendUpdates=none` query parameter is accepted on insert and patch.
4. `start.dateTime` with an offset plus `start.timeZone` is accepted together.
5. The token response includes `expires_in`. The connector falls back to 3600 seconds if it does not.
6. Google may offer a narrower scope, `calendar.app.created`, that covers only events created by this app. **UNVERIFIED:** whether it fits, since it might not allow patching events the app did not create and it may not appear in the consent screen the same way. Evaluate before switching. Keep `calendar.events` until then.

## Known gaps

- No retry or backoff inside the connector. Callers retry `uncertain` results with the same event ID or patch, following the PRD's bounded-retry rules.
- The 409 reconciliation checks only the start time. It does not compare the title, location, or end time.
- The connector does not verify that an event was created by this app before updating it.
- The consent CLI does not verify `state`, since there is no callback.
- Messages that name a time zone return `ambiguous` but are not converted. The app does not try to schedule in another zone.
- Month-day dates such as "Jan 8" are not parsed. They return `needs_date` so the owner can answer with a weekday or ISO date.
- Event titles can include attendee names, but the connector sends no invitations or outreach.
- The `EventIntent` contract accepts only `YYYY-MM-DD` and `HH:mm`. Relative phrases such as "Friday" need to come from the extractor as text, which `planEvent` accepts. That is a contract question for the lead.
- No live Google calls have been made. Everything is mock-tested.
