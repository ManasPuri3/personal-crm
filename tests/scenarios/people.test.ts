import { it, expect } from "vitest";
import { buildWorld, inbound } from "../../demo/mocks";
import { TEXT } from "../../demo/synthetic";
import { deps, loadHandleInbound, sentTexts } from "./harness";
import { appSuite } from "./suite";

// PRD row: "Met Maya from the evals startup." and the identity rules in the Attio bullet.
const app = await loadHandleInbound();

appSuite("PRD: people resolution asks instead of guessing", app, (run) => {
  it("ambiguous first-name match shows candidates, asks for a choice, and writes nothing", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.meetMayaAmbiguous));
    const reply = sentTexts(w).join("\n");
    expect(reply).toMatch(/Maya Chen/);
    expect(reply).toMatch(/Maya Rao/);
    expect(w.crm.notes).toHaveLength(0);
    expect(w.crm.calls.createPerson).toBe(0);
    expect(w.store.pendingRows.get(w.ownerSender)?.kind).toBe("choose_candidate");
  });

  it("a candidate number resolves the pending choice to the chosen record", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.meetMayaAmbiguous));
    await run(deps(w), inbound(w, TEXT.pickSecond));
    expect(w.crm.notes).toHaveLength(1);
    expect(w.crm.notes[0]?.personId).toBe("att_p_002");
    expect(w.store.pendingRows.has(w.ownerSender)).toBe(false);
  });

  it("an out-of-range candidate number re-asks and writes nothing", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.meetMayaAmbiguous));
    await run(deps(w), inbound(w, TEXT.pickNine));
    expect(w.crm.notes).toHaveLength(0);
    expect(w.store.pendingRows.get(w.ownerSender)?.kind).toBe("choose_candidate");
  });

  it("a first name with no match and no last name asks for a last name, email, or identifier", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.meetSam));
    expect(sentTexts(w).join("\n")).toMatch(/last name|email|identif/i);
    expect(w.crm.calls.createPerson).toBe(0);
    expect(w.crm.notes).toHaveLength(0);
  });

  it("a full name with no match creates one Attio person and one note on it", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.meetPriya));
    expect(w.crm.calls.createPerson).toBe(1);
    expect(w.crm.notes).toHaveLength(1);
    expect(w.crm.notes[0]?.personId).toMatch(/^att_p_/);
    expect(sentTexts(w).join("\n")).toMatch(/Priya Natarajan/);
  });

  it("an exact full-name match uses the existing record and never creates a duplicate person", async () => {
    const w = buildWorld();
    await run(deps(w), inbound(w, TEXT.meetMayaChen));
    expect(w.crm.calls.createPerson).toBe(0);
    expect(w.crm.notes[0]?.personId).toBe("att_p_001");
  });
});
