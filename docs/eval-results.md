# Example eval results (synthetic suite)

Provenance: **MOCKED**. Every connector, the model, and the clock are in-memory fakes with synthetic people.
Nothing here proves behavior against Sendblue, Attio, Airtable, Google Calendar, or OpenAI.

Totals: 356 passed, 0 failed, 0 skipped, of 356 tests.

Model tokens actually used: **0**. No live model request was made. Scenario "model calls" are scripted stand-ins,
and `docs/extract.md` lists the offline token-estimate eval (estimates only, not measured usage).

| Test file | Passed | Failed | Skipped |
|---|---:|---:|---:|
| `src/calendar/datetime.test.ts` | 20 | 0 | 0 |
| `src/calendar/google.test.ts` | 30 | 0 | 0 |
| `src/calendar/ids.test.ts` | 13 | 0 | 0 |
| `src/calendar/plan.test.ts` | 21 | 0 | 0 |
| `src/crm/airtable.test.ts` | 10 | 0 | 0 |
| `src/crm/attio.test.ts` | 20 | 0 | 0 |
| `src/extract/test/budget.test.ts` | 12 | 0 | 0 |
| `src/extract/test/dates.test.ts` | 38 | 0 | 0 |
| `src/extract/test/extractor.test.ts` | 50 | 0 | 0 |
| `src/extract/test/local.test.ts` | 27 | 0 | 0 |
| `src/extract/test/token-eval.test.ts` | 11 | 0 | 0 |
| `src/messaging/messaging.test.ts` | 38 | 0 | 0 |
| `tests/app-d1.test.ts` | 4 | 0 | 0 |
| `tests/contracts.test.ts` | 3 | 0 | 0 |
| `tests/scenarios/budget.test.ts` | 8 | 0 | 0 |
| `tests/scenarios/events.test.ts` | 11 | 0 | 0 |
| `tests/scenarios/mocks.test.ts` | 16 | 0 | 0 |
| `tests/scenarios/notes.test.ts` | 4 | 0 | 0 |
| `tests/scenarios/people.test.ts` | 6 | 0 | 0 |
| `tests/scenarios/replay.test.ts` | 5 | 0 | 0 |
| `tests/scenarios/security.test.ts` | 4 | 0 | 0 |
| `tests/scenarios/uncertain.test.ts` | 5 | 0 | 0 |

Regenerate with `npm run eval`.
