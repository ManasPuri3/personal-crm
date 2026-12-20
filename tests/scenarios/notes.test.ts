import { it, expect } from "vitest";
import { buildWorld, inbound } from "../../demo/mocks";
import { TEXT } from "../../demo/synthetic";
import { deps, loadHandleInbound, sentTexts } from "./harness";
import { appSuite } from "./suite";

// PRD row 1 and the Definition-of-done note/follow-up bullet.
const app = await loadHandleInbound();

appSuite("PRD: meeting notes and follow-ups", app, (run) => {
  it("meeting text writes one Attio note and one Airtable follow-up, and replies with the resolved date", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.meetMayaChen));
    expect(w.crm.notes).toHaveLength(1);
    expect(w.crm.notes[0]?.personId).toBe("att_p_001");
    expect(w.crm.tasks).toHaveLength(1);
    expect(w.crm.tasks[0]?.dueDate).toBe("2027-01-08");
    const reply = sentTexts(w).join("\n");
    expect(reply).toMatch(/Saved Maya Chen in Attio/);
    expect(reply).toMatch(/Jan(uary)? 8|Fri/);
  });

  it("a later deadline change updates the original Airtable task, not a new one", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.meetMayaChen));
    const originalTaskId = w.crm.tasks[0]?.taskId;
    await run(deps(w), inbound(w, TEXT.meetMayaDeadlineMoved));
    expect(w.crm.tasks).toHaveLength(1);
    expect(w.crm.tasks[0]?.taskId).toBe(originalTaskId);
    expect(w.crm.tasks[0]?.dueDate).toBe("2027-01-11");
  });

  it("a note with no explicit commitment writes to Attio and skips Airtable", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.meetJordanNoCommitment));
    expect(w.crm.notes).toHaveLength(1);
    expect(w.crm.tasks).toHaveLength(0);
  });

  it("the typed note command writes the same records with zero model calls", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.typedNote));
    expect(w.crm.notes).toHaveLength(1);
    expect(w.crm.tasks).toHaveLength(1);
    expect(w.crm.tasks[0]?.dueDate).toBe("2027-01-08");
    expect(w.extractor.calls).toHaveLength(0);
  });
});
