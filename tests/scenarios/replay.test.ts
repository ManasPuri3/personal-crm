import { it, expect } from "vitest";
import { buildWorld, inbound } from "../../demo/mocks";
import { TEXT } from "../../demo/synthetic";
import { deps, loadHandleInbound, sentTexts } from "./harness";
import { appSuite } from "./suite";

// DoD: replayed or concurrent deliveries yield one note, one task, or one event per intended action.
const app = await loadHandleInbound();

appSuite("DoD: replay and concurrent delivery", app, (run) => {
  it("a sequential replay of the same providerMessageId writes once and sends no second reply", async () => {
    const w = buildWorld();
    const m = inbound(w, TEXT.meetMayaChen, { providerMessageId: "pm_replay_1" });
    await run(deps(w), m);
    const sentAfterFirst = w.messenger.sent.length;
    await run(deps(w), m);
    expect(w.crm.notes).toHaveLength(1);
    expect(w.crm.tasks).toHaveLength(1);
    expect(w.messenger.sent.length).toBe(sentAfterFirst);
  });

  it("two concurrent deliveries of the same message create one note and one task", async () => {
    const w = buildWorld();
    const m = inbound(w, TEXT.meetMayaChen, { providerMessageId: "pm_concurrent_1" });
    await Promise.all([run(deps(w), m), run(deps(w), m)]);
    expect(w.crm.notes).toHaveLength(1);
    expect(w.crm.tasks).toHaveLength(1);
  });

  it("concurrent duplicate confirmations create one calendar event", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    const yes = inbound(w, TEXT.yes, { providerMessageId: "pm_yes_1" });
    await Promise.all([run(deps(w), yes), run(deps(w), yes)]);
    expect(w.calendar.createCalls).toHaveLength(1);
    expect(w.calendar.events.size).toBe(1);
  });

  it("a second, distinct yes after the event exists creates nothing more", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    await run(deps(w), inbound(w, TEXT.yes));
    await run(deps(w), inbound(w, TEXT.yes));
    expect(w.calendar.createCalls).toHaveLength(1);
    expect(w.calendar.events.size).toBe(1);
  });

  it("a replay of a delivered reply does not re-send it", async () => {
    const w = buildWorld();
    const m = inbound(w, TEXT.ping, { providerMessageId: "pm_ping_1" });
    await run(deps(w), m);
    await run(deps(w), m);
    expect(sentTexts(w).filter((t) => t === "pong")).toHaveLength(1);
  });
});
