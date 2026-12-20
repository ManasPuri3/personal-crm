import { it, expect } from "vitest";
import { buildWorld, inbound } from "../../demo/mocks";
import { OTHER_SENDER, TEXT } from "../../demo/synthetic";
import { deps, loadHandleInbound, sentTexts } from "./harness";
import { appSuite } from "./suite";

// DoD: unapproved senders cannot trigger work. Webhook-secret checks live in the messaging layer
// (src/messaging) and are out of this suite's reach; see the known-gaps list.
const app = await loadHandleInbound();

const expectNoWork = (w: ReturnType<typeof buildWorld>): void => {
  expect(sentTexts(w)).toHaveLength(0);
  expect(w.extractor.calls).toHaveLength(0);
  expect(w.budget.snapshot().reserveRequests).toBe(0);
  expect(w.crm.calls.findPerson + w.crm.calls.appendNote + w.crm.calls.upsertFollowUp + w.crm.calls.createPerson).toBe(0);
  expect(w.calendar.createCalls).toHaveLength(0);
  expect(w.store.pendingRows.size).toBe(0);
};

appSuite("DoD: unapproved senders cannot trigger work", app, (run) => {
  it("an unapproved sender's free-text note does no work", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.meetMayaChen, { sender: OTHER_SENDER }));
    expectNoWork(w);
  });

  it("an unapproved sender's ping gets no pong and no model call", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.ping, { sender: OTHER_SENDER }));
    expectNoWork(w);
  });

  it("an unapproved sender cannot confirm a pending owner preview", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    await run(deps(w), inbound(w, TEXT.yes, { sender: OTHER_SENDER }));
    expect(w.calendar.createCalls).toHaveLength(0);
    expect(w.store.pendingRows.has(w.ownerSender)).toBe(true);
  });

  it("control: the owner's ping does get a pong", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.ping));
    expect(sentTexts(w)).toContain("pong");
  });
});
