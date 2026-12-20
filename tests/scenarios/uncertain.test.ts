import { it, expect } from "vitest";
import { buildWorld, inbound } from "../../demo/mocks";
import { TEXT } from "../../demo/synthetic";
import { deps, loadHandleInbound, sentTexts } from "./harness";
import { appSuite } from "./suite";

// DoD: an uncertain provider write never yields a false success or an unsafe retry.
const app = await loadHandleInbound();

const SUCCESS_CLAIM = /^(Added|Created|Saved|Scheduled|Booked)\b/m;
const UNCERTAIN_WORDING = /uncertain|not (yet )?confirmed|could not confirm|couldn't confirm|check (your|the) calendar/i;

appSuite("DoD: uncertain writes are never reported as success", app, (run) => {
  it("an uncertain calendar create is reported as uncertain, never as added", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    w.faults.inject("calendar.create", "uncertain");
    await run(deps(w), inbound(w, TEXT.yes));
    const reply = sentTexts(w).join("\n");
    expect(reply).not.toMatch(SUCCESS_CLAIM);
    expect(reply).toMatch(UNCERTAIN_WORDING);
  });

  it("a replay after an uncertain calendar create does not issue a second create", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    const yes = inbound(w, TEXT.yes, { providerMessageId: "pm_yes_uncertain" });
    w.faults.inject("calendar.create", "uncertain");
    await run(deps(w), yes);
    await run(deps(w), yes);
    expect(w.calendar.createCalls).toHaveLength(1);
    expect(w.calendar.events.size).toBe(1);
  });

  it("an uncertain Attio note is not claimed as saved and is not blindly re-written on replay", async () => {
    const w = buildWorld();
    w.faults.inject("crm.appendNote", "uncertain");
    const m = inbound(w, TEXT.meetMayaChen, { providerMessageId: "pm_note_uncertain" });
    await run(deps(w), m);
    expect(sentTexts(w).join("\n")).not.toMatch(/Saved Maya Chen in Attio/);
    expect(sentTexts(w).join("\n")).toMatch(UNCERTAIN_WORDING);
    await run(deps(w), m);
    expect(w.crm.notes).toHaveLength(1);
  });

  it("a rejected Attio note is reported as failed and not as saved", async () => {
    const w = buildWorld();
    w.faults.inject("crm.appendNote", "fail");
    await run(deps(w), inbound(w, TEXT.meetMayaChen));
    const reply = sentTexts(w).join("\n");
    expect(reply).not.toMatch(/Saved Maya Chen in Attio/);
    expect(reply).toMatch(/fail|not saved|could not|couldn't/i);
    expect(w.crm.notes).toHaveLength(0);
  });

  it("a rejected calendar create reports failure and leaves no event behind", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    w.faults.inject("calendar.create", "fail");
    await run(deps(w), inbound(w, TEXT.yes));
    expect(sentTexts(w).join("\n")).not.toMatch(SUCCESS_CLAIM);
    expect(w.calendar.events.size).toBe(0);
  });
});
