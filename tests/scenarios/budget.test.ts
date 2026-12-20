import { it, expect } from "vitest";
import { buildWorld, inbound } from "../../demo/mocks";
import { TEXT } from "../../demo/synthetic";
import { deps, loadHandleInbound, sentTexts } from "./harness";
import { appSuite } from "./suite";

// DoD: exhausted budget and disabled-model scenarios still support typed commands;
// ping, confirmation, and typed capture make zero model calls.
const app = await loadHandleInbound();

appSuite("DoD: budget, model-off, and zero-model paths", app, (run) => {
  it("ping makes zero model calls and zero budget reservations", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.ping));
    expect(sentTexts(w)).toContain("pong");
    expect(w.extractor.calls).toHaveLength(0);
    expect(w.budget.snapshot().reserveRequests).toBe(0);
  });

  it("confirmation (yes) and typed event capture make zero model calls", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.typedDinner));
    await run(deps(w), inbound(w, TEXT.yes));
    expect(w.calendar.events.size).toBe(1);
    expect(w.extractor.calls).toHaveLength(0);
    expect(w.budget.snapshot().reserveRequests).toBe(0);
  });

  it("free text makes at most one model call per inbound message", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.meetMayaChen));
    expect(w.extractor.calls).toHaveLength(1);
    expect(w.budget.snapshot().reserveRequests).toBe(1);
  });

  it("exhausted daily call cap: free text is refused with no model request and points to typed commands", async () => {
    const w = buildWorld({ config: { modelCallsPerDay: 0 } });
    await run(deps(w), inbound(w, TEXT.dinnerThursday));
    expect(w.extractor.calls).toHaveLength(0);
    expect(w.calendar.createCalls).toHaveLength(0);
    expect(sentTexts(w).join("\n")).toMatch(/typed|event |note /i);
  });

  it("exhausted daily call cap: typed capture and confirmation still work", async () => {
    const w = buildWorld({ config: { modelCallsPerDay: 0 } });
    await run(deps(w), inbound(w, TEXT.typedNote));
    expect(w.crm.notes).toHaveLength(1);
    await run(deps(w), inbound(w, TEXT.typedDinner));
    await run(deps(w), inbound(w, TEXT.yes));
    expect(w.calendar.events.size).toBe(1);
    expect(w.extractor.calls).toHaveLength(0);
  });

  it("monthly token cap too small for the preflight estimate refuses the model with no call", async () => {
    const w = buildWorld({ config: { modelTokensPerMonth: 0 } });
    await run(deps(w), inbound(w, TEXT.meetMayaChen));
    expect(w.extractor.calls).toHaveLength(0);
    expect(w.crm.notes).toHaveLength(0);
    expect(w.budget.snapshot().acceptedCalls).toBe(0);
  });

  it("default lifetime allowance of zero keeps the model off even when AI is enabled", async () => {
    const w = buildWorld({ config: { aiEnabled: true, modelTokensLifetime: 0 } });
    await run(deps(w), inbound(w, TEXT.meetMayaChen));
    expect(w.extractor.calls).toHaveLength(0);
    expect(sentTexts(w).join("\n")).toMatch(/typed|note /i);
  });

  it("AI disabled: free text never reaches the model, and typed commands still work", async () => {
    const w = buildWorld({ config: { aiEnabled: false } });
    await run(deps(w), inbound(w, TEXT.meetMayaChen));
    expect(w.extractor.calls).toHaveLength(0);
    expect(w.crm.notes).toHaveLength(0);
    await run(deps(w), inbound(w, TEXT.typedNote));
    expect(w.crm.notes).toHaveLength(1);
    expect(w.extractor.calls).toHaveLength(0);
  });
});
