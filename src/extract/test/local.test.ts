import { describe, it, expect } from "vitest";
import { parseLocalCommand } from "../local";

describe("local commands", () => {
  it.each([["ping"], ["  PING  "], ["Ping"]])("recognizes ping from %j", (t) => {
    expect(parseLocalCommand(t)).toEqual({ type: "ping" });
  });

  it.each([["yes"], [" Yes "], ["y"], ["YES"]])("recognizes yes from %j", (t) => {
    expect(parseLocalCommand(t)).toEqual({ type: "yes" });
  });

  it.each([["cancel"], ["  Cancel\n"]])("recognizes cancel from %j", (t) => {
    expect(parseLocalCommand(t)).toEqual({ type: "cancel" });
  });

  it.each([["1", 1], [" 2 ", 2], ["9", 9], ["12", 12]])("recognizes candidate number %j", (t, index) => {
    expect(parseLocalCommand(t)).toEqual({ type: "choose", index });
  });

  it.each([["0"], ["100"], ["-1"], ["2.5"], ["1 2"]])("does not treat %j as a number choice", (t) => {
    expect(parseLocalCommand(t)).toBeNull();
  });

  it("parses the PRD typed event example exactly", () => {
    const cmd = parseLocalCommand("event Dinner with Maya | 2027-01-07 | 19:00 | 90m | Tamarine");
    expect(cmd).toEqual({
      type: "typed",
      intent: {
        type: "event",
        title: "Dinner with Maya",
        date: "2027-01-07",
        time: "19:00",
        durationMinutes: 90,
        location: "Tamarine",
        kind: "dinner",
      },
    });
  });

  it("parses the PRD typed note example exactly", () => {
    const cmd = parseLocalCommand("note Maya Chen | Met at the AI meetup | follow-up=Send repo | due=2027-01-08");
    expect(cmd).toEqual({
      type: "typed",
      intent: {
        type: "note",
        personName: "Maya Chen",
        noteText: "Met at the AI meetup",
        followUp: { task: "Send repo", dueDate: "2027-01-08" },
      },
    });
  });

  it("is case and whitespace tolerant for keywords and separators", () => {
    const cmd = parseLocalCommand("  EVENT   Coffee with Sam  |2027-01-07|  09:30 |   45M |  Cafe  ");
    expect(cmd).toEqual({
      type: "typed",
      intent: { type: "event", title: "Coffee with Sam", date: "2027-01-07", time: "09:30", durationMinutes: 45, location: "Cafe", kind: "other" },
    });
  });

  it("infers call kind from the title", () => {
    const cmd = parseLocalCommand("event Call with Jordan | 2027-01-08");
    expect(cmd).toMatchObject({ type: "typed", intent: { type: "event", kind: "call", date: "2027-01-08" } });
  });

  it("allows an event with only a title (missing fields are the caller's to ask about)", () => {
    expect(parseLocalCommand("event Coffee")).toBeNull(); // no pipe: plain free text
    expect(parseLocalCommand("event Coffee |")).toMatchObject({ type: "typed", intent: { type: "event", title: "Coffee", kind: "other" } });
  });

  it("returns a deterministic clarify for malformed typed events instead of free text", () => {
    const bad = [
      "event Dinner | 2027-02-30 | 19:00",
      "event Dinner | 2027-01-07 | 25:00",
      "event Dinner | 01/07/2027",
      "event Dinner | 2027-01-07 | 19:00 | 90 minutes",
      "event Dinner | 2027-01-07 | 19:00 | 0m",
      "event Dinner | a | b | c | d | e",
      "event | 2027-01-07",
    ];
    for (const t of bad) {
      const cmd = parseLocalCommand(t);
      expect(cmd, t).not.toBeNull();
      expect(cmd, t).toMatchObject({ type: "typed", intent: { type: "clarify" } });
    }
  });

  it("validates note fields strictly", () => {
    expect(parseLocalCommand("note Maya Chen |")).toMatchObject({ intent: { type: "clarify" } });
    expect(parseLocalCommand("note Maya Chen | follow-up=Send repo")).toMatchObject({ intent: { type: "clarify" } });
    expect(parseLocalCommand("note Maya Chen | Met | due=2027-01-08")).toMatchObject({ intent: { type: "clarify" } });
    expect(parseLocalCommand("note Maya Chen | Met | follow-up=Send | due=2027-13-01")).toMatchObject({ intent: { type: "clarify" } });
    expect(parseLocalCommand("note Maya Chen | Met | follow-up=A | follow-up=B")).toMatchObject({ intent: { type: "clarify" } });
    expect(parseLocalCommand("note Maya Chen | Met | color=blue")).toMatchObject({ intent: { type: "clarify" } });
    expect(parseLocalCommand("note Maya Chen | Met | email=not-an-email")).toMatchObject({ intent: { type: "clarify" } });
  });

  it("accepts optional note fields and does not accept attio IDs from text", () => {
    const ok = parseLocalCommand("note Maya Chen | Met | email=maya@example.com | context=AI meetup");
    expect(ok).toEqual({
      type: "typed",
      intent: { type: "note", personName: "Maya Chen", noteText: "Met", email: "maya@example.com", context: "AI meetup" },
    });
    const attio = parseLocalCommand("note Maya Chen | Met | attio=rec123");
    expect(attio).toMatchObject({ intent: { type: "clarify" } });
  });

  it("returns null for free text, including text that merely mentions commands", () => {
    expect(parseLocalCommand("Met Maya Chen at the Stanford AI meetup. She works on evals.")).toBeNull();
    expect(parseLocalCommand("Call with Jordan Friday.")).toBeNull();
    expect(parseLocalCommand("I said ping to them")).toBeNull();
    expect(parseLocalCommand("note Maya is great")).toBeNull();
    expect(parseLocalCommand("")).toBeNull();
    expect(parseLocalCommand("   ")).toBeNull();
  });
});
