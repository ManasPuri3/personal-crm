import { describe, it, expect } from "vitest";
import { buildWorld, inbound, FaultPlan } from "../../demo/mocks";
import { EXTRACTIONS, OTHER_SENDER, OWNER_SENDER, SEED_PEOPLE, TEXT } from "../../demo/synthetic";
import { deps } from "./harness";

// These run on every branch. They keep the harness honest even while the app is unwired.

describe("mock harness self-checks (always run)", () => {
  it("fault plan consumes injected faults in order, then returns null", () => {
    const f = new FaultPlan();
    f.inject("op", "fail", "uncertain");
    expect(f.next("op")).toBe("fail");
    expect(f.next("op")).toBe("uncertain");
    expect(f.next("op")).toBeNull();
    expect(f.next("other")).toBeNull();
  });

  it("messenger honors idempotency keys: one send per key", async () => {
    const w = buildWorld();
    const a = await w.messenger.send(OWNER_SENDER, "pong", "reply:job_1:0");
    const b = await w.messenger.send(OWNER_SENDER, "pong", "reply:job_1:0");
    expect(a.status).toBe("succeeded");
    expect(b).toEqual(a);
    expect(w.messenger.sent).toHaveLength(1);
  });

  it("messenger failure before delivery is not cached, so a retry can deliver", async () => {
    const w = buildWorld();
    w.faults.inject("messenger.send", "fail");
    const first = await w.messenger.send(OWNER_SENDER, "pong", "k1");
    expect(first.status).toBe("failed");
    expect(w.messenger.sent).toHaveLength(0);
    const second = await w.messenger.send(OWNER_SENDER, "pong", "k1");
    expect(second.status).toBe("succeeded");
    expect(w.messenger.sent).toHaveLength(1);
  });

  it("messenger uncertain send is delivered once and never re-sent under the same key", async () => {
    const w = buildWorld();
    w.faults.inject("messenger.send", "uncertain");
    const first = await w.messenger.send(OWNER_SENDER, "pong", "k2");
    expect(first.status).toBe("uncertain");
    const again = await w.messenger.send(OWNER_SENDER, "pong", "k2");
    expect(again.status).toBe("uncertain");
    expect(w.messenger.sent).toHaveLength(1);
  });

  it("Attio note writes have no idempotency: each call is a new row", async () => {
    const w = buildWorld();
    const note = { actionId: "a1", dateIso: "2027-01-05", text: "Met at meetup." };
    await w.crm.appendNote("att_p_001", note);
    await w.crm.appendNote("att_p_001", note);
    expect(w.crm.notes).toHaveLength(2);
  });

  it("findPerson: exact full name matches, first-name-only is ambiguous, unknown is none", async () => {
    const w = buildWorld();
    expect(await w.crm.findPerson({ name: "Maya Chen" })).toMatchObject({ kind: "match", person: { id: "att_p_001" } });
    const amb = await w.crm.findPerson({ name: "Maya" });
    expect(amb.kind).toBe("ambiguous");
    if (amb.kind === "ambiguous") expect(amb.candidates.map((c) => c.id).sort()).toEqual(["att_p_001", "att_p_002"]);
    expect(await w.crm.findPerson({ name: "Sam" })).toEqual({ kind: "none" });
    expect(await w.crm.findPerson({ name: "Priya Natarajan" })).toEqual({ kind: "none" });
  });

  it("Airtable upsert keyed by actionKey keeps one task and updates its deadline in place", async () => {
    const w = buildWorld();
    const first = await w.crm.upsertFollowUp({ actionKey: "k-repo", attioId: "att_p_001", task: "Send Maya the repo", dueDate: "2027-01-08" });
    const second = await w.crm.upsertFollowUp({ actionKey: "k-repo", attioId: "att_p_001", task: "Send Maya the repo", dueDate: "2027-01-11" });
    expect(w.crm.tasks).toHaveLength(1);
    expect(second.providerId).toBe(first.providerId);
    expect(w.crm.tasks[0]?.dueDate).toBe("2027-01-11");
  });

  it("calendar create is idempotent on eventId and update edits the same event", async () => {
    const w = buildWorld();
    const input = {
      eventId: "evt_1",
      title: "Dinner with Maya",
      startIso: "2027-01-07T19:00:00-08:00",
      endIso: "2027-01-07T20:30:00-08:00",
      timeZone: "America/Los_Angeles",
      location: "Tamarine",
    };
    await w.calendar.create(input);
    const again = await w.calendar.create(input);
    expect(again.status).toBe("succeeded");
    expect(w.calendar.events.size).toBe(1);
    const upd = await w.calendar.update("evt_1", { startIso: "2027-01-07T19:30:00-08:00" });
    expect(upd.status).toBe("succeeded");
    expect(w.calendar.events.size).toBe(1);
    expect(w.calendar.events.get("evt_1")?.startIso).toBe("2027-01-07T19:30:00-08:00");
    expect((await w.calendar.update("evt_missing", { title: "x" })).status).toBe("failed");
  });

  it("uncertain calendar create stores the event but reports uncertain", async () => {
    const w = buildWorld();
    w.faults.inject("calendar.create", "uncertain");
    const r = await w.calendar.create({ eventId: "evt_2", title: "Call", startIso: "2027-01-08T10:00:00-08:00", endIso: "2027-01-08T10:30:00-08:00", timeZone: "America/Los_Angeles" });
    expect(r.status).toBe("uncertain");
    expect(r.link).toBeUndefined();
    expect(w.calendar.events.has("evt_2")).toBe(true);
  });

  it("budget refuses when caps are zero and counts every preflight request", async () => {
    const w = buildWorld({ config: { modelCallsPerDay: 0 } });
    expect(await w.budget.reserve(1000)).toBe(false);
    expect(w.budget.snapshot()).toMatchObject({ reserveRequests: 1, acceptedCalls: 0, refusedCalls: 1 });
  });

  it("default lifetime allowance is zero, so the model stays off until configured", async () => {
    const w = buildWorld({ config: { modelTokensLifetime: 0 } });
    expect(await w.budget.reserve(1)).toBe(false);
  });

  it("budget reservation holds on unknown usage and adjusts on actual usage", async () => {
    const w = buildWorld();
    expect(await w.budget.reserve(800)).toBe(true);
    await w.budget.record(null);
    expect(w.budget.snapshot().monthTokens).toBe(800);
    expect(await w.budget.reserve(500)).toBe(true);
    await w.budget.record(120);
    expect(w.budget.snapshot().monthTokens).toBe(920);
  });

  it("store claims are first-writer-wins", async () => {
    const w = buildWorld();
    expect(await w.store.receipts.claim("pm_x", "2027-01-05T18:00:00Z", "lease_a")).toBe("claimed");
    expect(await w.store.receipts.claim("pm_x", "2027-01-05T18:00:00Z", "lease_b")).toBe("duplicate");
    const first = await w.store.actions.begin({ actionId: "act_1", jobId: "job_1", kind: "attio_note" });
    expect(first.state).toBe("new");
    const second = await w.store.actions.begin({ actionId: "act_1", jobId: "job_1", kind: "attio_note" });
    expect(second.state).toBe("exists");
  });

  it("extractor counts every call and returns clarify for unscripted text", async () => {
    const w = buildWorld();
    const out = await w.extractor.extract(inbound(w, "nothing scripted here"));
    expect(out.type).toBe("clarify");
    await w.extractor.extract(inbound(w, TEXT.meetMayaChen));
    expect(w.extractor.calls).toHaveLength(2);
  });

  it("MemoryStore satisfies the AppDeps shape (compile-time contract check)", () => {
    const w = buildWorld();
    const d = deps(w);
    expect(d.ownerSender).toBe(OWNER_SENDER);
  });

  it("synthetic data: reserved fictional 555-01xx numbers, reserved example domains, invented names only", () => {
    expect(OWNER_SENDER).toMatch(/^\+1\d{3}55501\d{2}$/);
    expect(OTHER_SENDER).toMatch(/^\+1\d{3}55501\d{2}$/);
    for (const p of SEED_PEOPLE) {
      if (p.email) expect(p.email).toMatch(/@example\.(com|org|net)$/);
    }
    for (const [, v] of EXTRACTIONS) {
      if (v instanceof Error) continue;
      if ("personName" in v && v.email) expect(v.email).toMatch(/@example\.(com|org|net)$/);
    }
  });
});
