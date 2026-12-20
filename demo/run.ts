/**
 * No-keys demo: `npm run demo`.
 *
 * Replays a scripted, fully synthetic conversation through the in-memory mocks and prints a transcript.
 * With src/app wired (exports handleInbound), each step also checks its expectation and the exit code
 * reflects pass/fail. Without it, the script is printed as a dry run and the exit code is 0.
 * Reads no environment variables and makes no network calls.
 */
import { APP_ENTRY, deps, loadHandleInbound, type HandleInbound } from "../tests/scenarios/harness";
import { buildWorld, inbound, type World } from "./mocks";
import { TEXT } from "./synthetic";

type Check = (w: World, replies: string[]) => string | null;

interface Step {
  label: string;
  text: string;
  /** Re-deliver the exact message from an earlier step (same providerMessageId). */
  replayOf?: number;
  /** Advance the mock clock before this step, in minutes. */
  advanceMin?: number;
  check?: Check;
}

const ok = (cond: boolean, msg: string): string | null => (cond ? null : msg);

const STEPS: Step[] = [
  {
    label: "health check",
    text: TEXT.ping,
    check: (_w, r) => ok(r.includes("pong"), "expected pong"),
  },
  {
    label: "meeting note with a deadline",
    text: TEXT.meetMayaChen,
    check: (w, r) =>
      ok(w.crm.notes.length === 1 && w.crm.tasks.length === 1, "expected one note and one follow-up") ??
      ok(r.some((t) => t.includes("Maya Chen")), "reply should name the saved person"),
  },
  {
    label: "same delivery again (replay)",
    text: TEXT.meetMayaChen,
    replayOf: 1,
    check: (w, r) => ok(w.crm.notes.length === 1 && r.length === 0, "replay must not write or reply again"),
  },
  {
    label: "ambiguous first name",
    text: TEXT.meetMayaAmbiguous,
    check: (w, r) =>
      ok(w.crm.notes.length === 1, "ambiguous match must not write") ??
      ok(r.some((t) => t.includes("Maya Rao")) && r.some((t) => t.includes("Maya Chen")), "reply should list both candidates"),
  },
  {
    label: "choose candidate 2",
    text: TEXT.pickSecond,
    check: (w) => ok(w.crm.notes.at(-1)?.personId === "att_p_002", "choice 2 should target the second candidate"),
  },
  {
    label: "event with a date but no time",
    text: TEXT.callJordanFriday,
    check: (w, r) => ok(r.some((t) => /What time/.test(t)) && w.calendar.createCalls.length === 0, "should ask for the time"),
  },
  {
    label: "time reply completes the draft",
    text: TEXT.callJordanAt3,
    check: (w, r) => ok(r.some((t) => /30 ?min/.test(t)) && w.calendar.createCalls.length === 0, "should preview a 30-minute call, unwritten"),
  },
  {
    label: "confirm the call",
    text: TEXT.yes,
    check: (w) => ok(w.calendar.events.size === 1, "yes should write exactly one event"),
  },
  {
    label: "dinner preview",
    text: TEXT.dinnerThursday,
    check: (w, r) =>
      ok(w.calendar.events.size === 1, "preview must not write") ??
      ok(r.some((t) => /Thu/.test(t) && /90 ?min/.test(t)), "preview should show weekday and duration"),
  },
  {
    label: "confirm dinner",
    text: TEXT.yes,
    check: (w) => ok(w.calendar.events.size === 2, "yes should write the dinner"),
  },
  {
    label: "reschedule dinner",
    text: TEXT.moveDinner,
    check: (w) => ok(w.calendar.updateCalls.length === 0, "preview must not update yet"),
  },
  {
    label: "confirm reschedule",
    text: TEXT.yes,
    check: (w) => ok(w.calendar.updateCalls.length === 1 && w.calendar.events.size === 2, "reschedule should edit the same event"),
  },
  {
    label: "vague coffee request",
    text: TEXT.coffeeSometime,
    check: (w, r) => ok(r.some((t) => t.includes("?")) && w.calendar.createCalls.length === 2, "should ask, not create"),
  },
  {
    label: "typed dinner (zero model calls)",
    text: TEXT.typedDinner,
    check: (w) => ok(w.calendar.createCalls.length === 2, "typed capture should preview only"),
  },
  {
    label: "cancel",
    text: TEXT.cancel,
    check: (w) => ok(w.store.pendingRows.size === 0, "cancel should clear the pending preview"),
  },
  {
    label: "health check again",
    text: TEXT.ping,
    advanceMin: 5,
    check: (_w, r) => ok(r.includes("pong"), "expected pong"),
  },
];

function summarize(w: World): void {
  const b = w.budget.snapshot();
  console.log("");
  console.log("Summary (synthetic, in-memory):");
  console.log(`  Attio notes written:       ${w.crm.notes.length}`);
  console.log(`  Airtable follow-ups:       ${w.crm.tasks.length}`);
  console.log(`  Calendar events:           ${w.calendar.events.size} (updates: ${w.calendar.updateCalls.length})`);
  console.log(`  Replies sent:              ${w.messenger.sent.length}`);
  console.log(`  Model calls (free text):   ${w.extractor.calls.length}`);
  console.log(`  Budget reservations:       ${b.acceptedCalls} accepted, ${b.refusedCalls} refused`);
  console.log(`  Model tokens used:         0 (mock; no provider calls are made)`);
}

async function main(): Promise<number> {
  const app: HandleInbound | null = await loadHandleInbound();
  const w = buildWorld();
  const delivered: ReturnType<typeof inbound>[] = [];

  console.log("Personal CRM mock demo (synthetic data, no keys, no network)");
  console.log(`App entry: ${APP_ENTRY} ${app ? "(wired)" : "(not wired: dry run, script only)"}`);
  console.log("");

  let failures = 0;
  for (const [i, step] of STEPS.entries()) {
    if (step.advanceMin) w.clock.advance(step.advanceMin * 60_000);
    const m = step.replayOf !== undefined ? delivered[step.replayOf] : undefined;
    const message = m ?? inbound(w, step.text);
    delivered[i] = message;
    console.log(`[${i + 1}] ${step.label}`);
    console.log(`  > ${step.text}${step.replayOf !== undefined ? "   (replay)" : ""}`);

    if (!app) {
      continue;
    }

    const before = w.messenger.sent.length;
    await app(deps(w), message);
    const replies = w.messenger.sent.slice(before).map((s) => s.text);
    for (const r of replies) console.log(`  < ${r}`);
    if (replies.length === 0) console.log("  < (no reply)");

    const err = step.check?.(w, replies) ?? null;
    if (err) {
      failures += 1;
      console.log(`  FAIL: ${err}`);
    } else if (step.check) {
      console.log("  PASS");
    }
  }

  if (!app) {
    console.log("");
    console.log("Dry run: src/app does not export handleInbound yet, so no replies were produced.");
    console.log("Scenario specs in tests/scenarios/ are skipped with a TODO until it does.");
    return 0;
  }

  summarize(w);
  console.log("");
  console.log(failures === 0 ? "All demo expectations passed." : `${failures} demo expectation(s) failed.`);
  return failures === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error("Demo crashed:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  },
);
