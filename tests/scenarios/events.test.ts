import { it, expect } from "vitest";
import { buildWorld, inbound } from "../../demo/mocks";
import { TEXT } from "../../demo/synthetic";
import { deps, loadHandleInbound, sentTexts } from "./harness";
import { appSuite } from "./suite";

// PRD rows: dinner preview and yes, missing time, reschedule, coffee; DoD event bullet; no invitations.
const app = await loadHandleInbound();
const MIN = 60_000;
const instant = (iso: string): number => Date.parse(iso);

appSuite("PRD: calendar events", app, (run) => {
  it("dinner preview shows weekday, date, time, zone, duration, and location before any write", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    expect(w.calendar.createCalls).toHaveLength(0);
    const reply = sentTexts(w).join("\n");
    expect(reply).toMatch(/Thu/);
    expect(reply).toMatch(/Jan(uary)? 7|1\/7|2027-01-07/);
    expect(reply).toMatch(/7:00 ?PM|19:00/i);
    expect(reply).toMatch(/90 ?min/);
    expect(reply).toMatch(/Tamarine/);
    expect(reply).toMatch(/America\/Los_Angeles|Pacific/);
  });

  it("yes writes exactly one event with the right instant, zone, and duration, and reports the link", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    await run(deps(w), inbound(w, TEXT.yes));
    expect(w.calendar.createCalls).toHaveLength(1);
    expect(w.calendar.events.size).toBe(1);
    const ev = [...w.calendar.events.values()][0];
    expect(ev).toBeDefined();
    if (!ev) return;
    expect(instant(ev.startIso)).toBe(instant("2027-01-07T19:00:00-08:00"));
    expect(instant(ev.endIso) - instant(ev.startIso)).toBe(90 * MIN);
    expect(ev.timeZone).toBe("America/Los_Angeles");
    expect(sentTexts(w).join("\n")).toMatch(/https?:\/\//);
  });

  it("an event with a date but no time asks a question and keeps the pending draft", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.callJordanFriday));
    expect(sentTexts(w).join("\n")).toMatch(/What time/);
    expect(w.calendar.createCalls).toHaveLength(0);
    expect(w.store.pendingRows.get(w.ownerSender)?.kind).toBe("need_field");
  });

  it("the time reply completes the draft, shows a 30-minute call preview, and still waits for yes", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.callJordanFriday));
    await run(deps(w), inbound(w, TEXT.callJordanAt3));
    expect(w.calendar.createCalls).toHaveLength(0);
    expect(sentTexts(w).join("\n")).toMatch(/30 ?min/);
    expect(w.store.pendingRows.get(w.ownerSender)?.kind).toBe("confirm_event");
    await run(deps(w), inbound(w, TEXT.yes));
    const ev = [...w.calendar.events.values()][0];
    expect(ev && instant(ev.endIso) - instant(ev.startIso)).toBe(30 * MIN);
  });

  it("reschedule edits the same event after confirmation and creates no second event", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    await run(deps(w), inbound(w, TEXT.yes));
    const createdId = w.calendar.createCalls[0]?.eventId;
    await run(deps(w), inbound(w, TEXT.moveDinner));
    expect(sentTexts(w).join("\n")).toMatch(/7:30|19:30/);
    expect(w.calendar.updateCalls).toHaveLength(0);
    await run(deps(w), inbound(w, TEXT.yes));
    expect(w.calendar.createCalls).toHaveLength(1);
    expect(w.calendar.updateCalls).toHaveLength(1);
    expect(w.calendar.updateCalls[0]?.eventId).toBe(createdId);
    expect(w.calendar.events.size).toBe(1);
    expect(instant(w.calendar.events.get(createdId ?? "")?.startIso ?? "")).toBe(instant("2027-01-07T19:30:00-08:00"));
  });

  it("reschedule with several matching events asks which one and updates none", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.typedDinner));
    await run(deps(w), inbound(w, TEXT.yes));
    await run(deps(w), inbound(w, TEXT.typedDinnerLate));
    await run(deps(w), inbound(w, TEXT.yes));
    expect(w.calendar.events.size).toBe(2);
    await run(deps(w), inbound(w, TEXT.moveDinner));
    expect(sentTexts(w).join("\n")).toMatch(/which|choose|several|two/i);
    await run(deps(w), inbound(w, TEXT.yes));
    expect(w.calendar.updateCalls).toHaveLength(0);
  });

  it("no invitations: event inputs carry no attendee fields and replies never mention inviting anyone", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    await run(deps(w), inbound(w, TEXT.yes));
    const allowed = new Set(["eventId", "title", "startIso", "endIso", "timeZone", "location"]);
    for (const c of w.calendar.createCalls) {
      for (const key of Object.keys(c)) expect(allowed.has(key)).toBe(true);
      expect(c.title).not.toMatch(/@/);
    }
    expect(sentTexts(w).join("\n")).not.toMatch(/invit/i);
  });

  it("a vague coffee request asks a question and creates no event", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.coffeeSometime));
    expect(sentTexts(w).join("\n")).toMatch(/\?/);
    expect(w.calendar.createCalls).toHaveLength(0);
    expect(w.store.pendingRows.get(w.ownerSender)?.kind).not.toBe("confirm_event");
  });

  it("a new request while a preview is pending never lets the old dinner be written by a later yes", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    await run(deps(w), inbound(w, TEXT.callJordanFriday));
    expect(w.store.pendingRows.size).toBe(1);
    await run(deps(w), inbound(w, TEXT.yes));
    expect(w.calendar.createCalls.some((c) => c.title === "Dinner with Maya")).toBe(false);
  });

  it("a changed preview replaces the old one, so yes writes the new time only", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    await run(deps(w), inbound(w, TEXT.typedDinnerLate));
    await run(deps(w), inbound(w, TEXT.yes));
    expect(w.calendar.createCalls).toHaveLength(1);
    expect(instant(w.calendar.createCalls[0]?.startIso ?? "")).toBe(instant("2027-01-07T20:00:00-08:00"));
  });

  it("a confirmation expires after 24 hours and yes then writes nothing", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    w.clock.advance(25 * 60 * MIN);
    await run(deps(w), inbound(w, TEXT.yes));
    expect(w.calendar.createCalls).toHaveLength(0);
  });
});
