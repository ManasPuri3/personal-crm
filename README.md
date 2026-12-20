# Personal CRM

A single-user iPhone assistant you text from Messages. It saves notes about people you meet and puts scheduled events on your Google Calendar, then replies in the same conversation with what it saved, what needs your input, or what failed. It runs on **Cloudflare Workers Free**, so it works while your computer is off.

This repository uses synthetic people and placeholder values only. The live deployment is personal and single-user.

## Try it with no keys

```bash
npm install
npm run demo      # scripted synthetic conversation against in-memory mocks
npm test          # full suite, mocked
npm run eval      # regenerates docs/eval-results.md
```

Requires Node 22.13+ (some tests use `node:sqlite`).

## What you can text

| You text | The app does |
|---|---|
| `ping` | Replies `pong`. No model call. |
| `Met Maya Chen at the AI meetup. Send her my repo Friday.` | Finds or creates the Attio person, appends a dated note, and upserts an Airtable follow-up if a commitment is clear. |
| `Met Maya from the evals startup.` | If several records match, lists them and asks you to choose. Writes nothing until you do. |
| `Dinner with Maya Thursday at 7 pm at Tamarine.` | Previews weekday, date, time, zone, location and duration. `yes` writes the event. |
| `Call with Jordan Friday.` | Asks `What time ...?` and keeps the draft. |
| `Actually, move dinner with Maya to 7:30 pm.` | Previews the change and, after `yes`, edits the same event. |
| `event Dinner with Maya \| 2027-01-07 \| 19:00 \| 90m \| Tamarine` | Typed form. No model call. |
| `note Maya Chen \| Met at the AI meetup \| follow-up=Send repo \| due=2027-01-08` | Typed form. No model call. |

`yes`, `cancel` and candidate numbers are handled locally. One pending confirmation per sender, expiring after 24 hours.

## Architecture

```mermaid
flowchart LR
  P[iPhone Messages] -->|iMessage| S[Sendblue shared line]
  S -->|webhook + secret header| W[Worker fetch: verify, allowlist, dedupe]
  W -->|enqueue| Q[(Cloudflare Queue)]
  Q --> C[Queue consumer: lease, ping/pong]
  C --> A[handleInbound]
  A --> L[Local commands: ping yes cancel numbers typed]
  A -->|free text, max 1 call, budget-gated| M[OpenAI extractor]
  A --> CRM[Attio notes + Airtable upsert]
  A --> CAL[Google Calendar create/update]
  A --> D[(D1: receipts, pending, actions, events, budget)]
  A -->|reply| S
```

A model only extracts fields. Application code decides which actions may execute, persists each action before running it, and never reports a write it could not confirm. Uncertain writes are reported as uncertain and are not retried.

| Path | Purpose |
|---|---|
| `src/contracts/` | Shared types and schemas |
| `src/messaging/` | Sendblue ingress, reply adapter, queue consumer, Worker entry |
| `src/extract/` | Typed commands, model extractor, budget |
| `src/crm/` | Attio and Airtable connectors |
| `src/calendar/` | Google Calendar connector, date rules, consent helper |
| `src/app/` | `handleInbound` orchestration, D1 app store, wiring |
| `migrations/` | D1 schema |
| `tests/`, `demo/` | Scenarios, mocks, demo harness |
| `.claude/agents/` | Build roles, including the read-only verifier |

## Spending rules

No paid subscriptions, upgrades, overages or billing activation. If a free plan changes, pause the feature instead of paying.

- Live AI is **off** by default (`AI_ENABLED=false`) and the lifetime token allowance defaults to **0**. Enable it only after checking your OpenAI credit terms and billing settings. There is no automatic model substitution.
- Caps: 10 model calls per day, 20,000 tokens per month, 1,500 input characters, 200 output tokens, at most one model call per message. Airtable calls stop at 800 per month. A new follow-up costs two Airtable calls.
- Past any cap, or with AI off, typed commands keep working.
- Fallback if iMessage becomes unavailable: a free iPhone Shortcut that calls the backend. That is a different input with an on-screen result, and it gives no automatic iMessage reply.

## Setup and rollback

See [docs/setup.md](docs/setup.md). Provider details: [messaging](docs/messaging.md), [calendar](docs/calendar.md), [extraction and budget](docs/extract.md).

## Status

All checks in this repository are mocked unless marked otherwise. Live behavior against each provider is **unverified** until the owner completes setup and runs the live smoke tests listed in [docs/setup.md](docs/setup.md). Example mocked results: [docs/eval-results.md](docs/eval-results.md).
