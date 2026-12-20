# Extraction and budget (`src/extract/`)

This module turns an inbound text into an `Intent` or a `LocalCommand`. It has three parts:

1. A zero-model parser for commands (`parseLocalCommand`).
2. A model extractor for free text (`ModelExtractor`), which makes at most one request per message.
3. A budget (`D1Budget`) that reserves capacity before each request and records actual usage afterward.

Application code decides what executes. The model only fills intent fields.

## Flow for one inbound message

```
text
 ├─ local command?  ── yes ──> return LocalCommand           (0 model calls, 0 budget writes)
 ├─ over 1500 chars / blank ─> deterministic clarify         (0 model calls)
 ├─ aiEnabled=false or no key ─> typed-command fallback      (0 model calls, 0 budget writes)
 ├─ budget.reserve(preflight) ─ false ──> typed-command fallback (0 model calls)
 └─ one POST /responses
      ├─ non-2xx, timeout, network error ──> fallback, record(null)  (reservation kept)
      ├─ 2xx, usage known ──> record(total)                          (refund or add difference)
      └─ 2xx, usage unknown ──> record(null)                         (reservation kept)
         └─ output parsed with strict zod schema, dates resolved in code,
            Intent.safeParse ─ fail ──> clarify fallback (rejected)
```

## Local commands (zero model)

| Input (case and spacing tolerant) | Result |
|---|---|
| `ping` | `{ type: "ping" }` |
| `yes`, `y` | `{ type: "yes" }` |
| `cancel` | `{ type: "cancel" }` |
| `1` to `99` (no leading zero) | `{ type: "choose", index }`, 1-based |
| `event Dinner with Maya \| 2027-01-07 \| 19:00 \| 90m \| Tamarine` | `typed` event, `kind` inferred from title (`dinner`, `call`, else `other`) |
| `note Maya Chen \| Met at the AI meetup \| follow-up=Send repo \| due=2027-01-08` | `typed` note with `followUp` |

Rules:

- Event fields after the title are positional and all optional: date `YYYY-MM-DD`, time `HH:MM` (24-hour), duration `<n>m`, location. Empty slots are allowed (`event Coffee | | 10:00`).
- Note fields: name, then note text (required), then `key=value` pairs. Keys: `follow-up`, `due` (requires `follow-up`), `email`, `context`. Duplicate or unknown keys are rejected. `attio` IDs are deliberately not accepted from typed text.
- Validation uses the contracts' `Intent` schema plus calendar-date checks, so `2027-02-30` is rejected.
- A message beginning with `event` or `note` and containing `|` is treated as a typed command. If it is malformed, the parser returns `{ type: "typed", intent: { type: "clarify", question } }` with a deterministic question. It does not fall through to the model.
- Anything else returns `null` and goes to the extractor.

## Model extractor

- Endpoint: `POST {openaiBaseUrl}/responses`, default base `https://api.openai.com/v1`.
- Body: `model` (from config, default `gpt-6-luna`, never substituted), `reasoning: { effort: "none" }`, `max_output_tokens: 200`, `text.format` of type `json_schema` with `strict: true`, `store: false`.
- Input: a short system instruction, plus a user JSON object containing the current `message` text and, when present, a sanitized `pending` hint.
- Sanitized pending hint (`PendingHint`): `kind`, `draftType`, `missing`, `personName`, `title`, `date`, `time`. Any other key (IDs, raw text, contact details) is stripped.
- Never sent: sender, provider IDs, the API key, CRM history, contacts, or the thread.
- The schema is flat and all-nullable (OpenAI strict mode requires every property in `required`). Output validation is strict: unknown keys are rejected.
- Dates and times are not computed by the model. It returns phrases in `dateText`, `timeText`, and `followUpDueText`, and code resolves them with the message timestamp and `timeZone`:
  - `YYYY-MM-DD`, `today`, `tomorrow`, and weekday names. A bare weekday means the same day or the next one on or after today. `next <weekday>` means a day strictly after today.
  - `HH:MM`, `7 pm`, `7:30pm`, `7:30 p.m.`, `noon`. A bare `7` is ambiguous and stays unresolved.
  - Anything unresolved becomes `undefined`, so the calendar flow asks the user.

Pending hint shape accepted by `extract(msg, pendingHint)`:

```ts
{ kind: "need_field" | "choose_candidate" | "confirm_event",
  draftType?: "note" | "event" | "reschedule",
  missing?: string[], personName?: string, title?: string, date?: string, time?: string }
```

## Budget

Storage is the existing `budget(scope, period, used)` table (`migrations/0001_init.sql`). Periods use the configured time zone.

| Counter | Scope / period | Cap config |
|---|---|---|
| Calls | `model_calls` / `day:YYYY-MM-DD` | `modelCallsPerDay` (default 10) |
| Monthly tokens | `model_tokens` / `month:YYYY-MM` | `modelTokensPerMonth` (default 20000) |
| Lifetime tokens | `model_tokens` / `lifetime` | `modelTokensLifetime` (default 0 = model disabled) |

`reserve(tokens)`:

1. Lifetime allowance `<= 0` returns `false` with no writes.
2. Each counter is one conditional `UPDATE ... WHERE used + ? <= cap`, which checks and increments in a single statement.
3. If a later counter fails, earlier increments are undone with compensating updates.
4. A crash between steps over-counts, which fails closed.

`record(actual)`:

- `null` (usage unknown, request failed, timed out, non-2xx): the full reservation stays counted.
- A number: the token counters are adjusted by `actual - reserved`. The call count is never refunded.
- `record` must follow a successful `reserve` on the same instance. Create one budget per job. A second `reserve` before `record` throws.

Preflight reservation = `ceil(serializedRequestChars / 3)` + 200 output tokens. The request includes the instruction and schema, so the estimate covers the full prompt. The `/3` divisor is conservative for JSON.

Wire-up for the lead:

```ts
const budget = new D1Budget(d1Storage(env.DB), budgetLimitsFrom(config), config.timeZone);
const extractor = new ModelExtractor({ config: ExtractConfig.parse(config), apiKey: env.OPENAI_API_KEY, fetch, budget });
```

## Fallback replies (deterministic)

Returned as `{ type: "clarify", question }` when AI is off, a cap is hit, the output is invalid, or the message is too long. They list the typed commands and never call the model.

## Estimates from synthetic fixtures

`src/extract/fixtures/token-eval.synthetic.json` holds synthetic messages used by `token-eval.test.ts`. Current estimates (chars / 3):

| Case | Message chars | Input estimate | Reservation |
|---|---|---|---|
| Fixed overhead (instruction plus schema, empty message) | 0 | 592 | 792 |
| Typical note or event | 50 to 90 | about 610 to 625 | about 810 to 825 |
| Long note | 706 | 827 | 1027 |
| Worst case (1500 chars) | 1500 | 1092 | 1292 |

Estimates only. Real token counts are UNVERIFIED until an owner-approved live check records the `usage` returned by the API. Use that to tune the divisor.

## Assumptions and unverified details

- UNVERIFIED: the Responses API parameters `reasoning: { effort: "none" }`, `text.format` with `json_schema` and `strict`, `max_output_tokens`, `store`, and the `usage.total_tokens` / `input_tokens` / `output_tokens` field names. These follow the public docs as recalled. Confirm against the live API before enabling AI.
- UNVERIFIED: `gpt-6-luna` availability, pricing, and that it accepts `reasoning: none`. The PRD requires a build-time check.
- UNVERIFIED: the `system` role for the instruction (`developer` may be preferred).
- The D1 binding shape (`prepare().bind().run()` returning `meta.changes`) is assumed. It is not checked against the live binding types.
- Node 22.13+ is needed to run the budget tests (`node:sqlite`). They do not run on Workers.

## Known gaps

- No retry for transient errors, by design (one call maximum).
- `reschedule` is produced by the model only. No typed reschedule form exists.
- Weekday resolution is a simple next-occurrence rule. The calendar connector should own final timezone conversion.
- `pendingHint` is accepted only in the flat shape above. The lead must map the stored `PendingAction.payload` into it.
- Budget `record` depends on same-instance state. A Worker that splits reserve and record across invocations would lose the pending amount and keep the full reservation, which is safe but over-counts.
- No live evaluation has been run. No model calls were made during development.
