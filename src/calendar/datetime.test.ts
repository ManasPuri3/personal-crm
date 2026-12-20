import { describe, it, expect } from "vitest";
import { resolveDate, resolveTime, resolveWallTime, type TimeContext } from "./datetime";

// Synthetic message: Wednesday 2027-01-06 10:00 Pacific (PST, UTC-8).
const LA: TimeContext = { receivedAtIso: "2027-01-06T10:00:00-08:00", timeZone: "America/Los_Angeles" };
const LA_ZONE = "America/Los_Angeles";

describe("resolveDate", () => {
  it("resolves today and tomorrow from the message timestamp", () => {
    expect(resolveDate("today", LA)).toEqual({ kind: "resolved", isoDate: "2027-01-06" });
    expect(resolveDate("tomorrow", LA)).toEqual({ kind: "resolved", isoDate: "2027-01-07" });
  });

  it("resolves a bare weekday to the next occurrence", () => {
    // Wednesday message: "Friday" is Jan 8, "Thursday" is Jan 7.
    expect(resolveDate("Friday", LA)).toEqual({ kind: "resolved", isoDate: "2027-01-08" });
    expect(resolveDate("thu", LA)).toEqual({ kind: "resolved", isoDate: "2027-01-07" });
    expect(resolveDate("on Friday", LA)).toEqual({ kind: "resolved", isoDate: "2027-01-08" });
    expect(resolveDate("this Friday", LA)).toEqual({ kind: "resolved", isoDate: "2027-01-08" });
  });

  it("returns ambiguous when the weekday is today", () => {
    expect(resolveDate("Wednesday", LA)).toEqual({
      kind: "ambiguous",
      candidates: ["2027-01-06", "2027-01-13"],
      reason: "that weekday is today",
    });
  });

  it("returns ambiguous for 'next <weekday>'", () => {
    expect(resolveDate("next Friday", LA)).toEqual({
      kind: "ambiguous",
      candidates: ["2027-01-08", "2027-01-15"],
      reason: "'next' could mean either of these weeks",
    });
  });

  it("uses the configured zone, not UTC, for the message day", () => {
    // 2027-01-07T07:30Z is still Jan 6 evening in Los Angeles.
    const ctx = { receivedAtIso: "2027-01-07T07:30:00Z", timeZone: LA_ZONE };
    expect(resolveDate("today", ctx)).toEqual({ kind: "resolved", isoDate: "2027-01-06" });
    expect(resolveDate("tomorrow", ctx)).toEqual({ kind: "resolved", isoDate: "2027-01-07" });
  });

  it("accepts exact ISO dates and rejects impossible ones", () => {
    expect(resolveDate("2027-01-07", LA)).toEqual({ kind: "resolved", isoDate: "2027-01-07" });
    expect(resolveDate("2027-02-30", LA).kind).toBe("unknown");
  });

  it("returns unknown for empty or unrecognized input instead of guessing", () => {
    expect(resolveDate("", LA).kind).toBe("unknown");
    expect(resolveDate("someday", LA).kind).toBe("unknown");
    expect(resolveDate("Jan 8", LA).kind).toBe("unknown");
  });
});

describe("resolveTime", () => {
  it("parses am/pm forms", () => {
    expect(resolveTime("7 pm")).toEqual({ kind: "resolved", time: "19:00" });
    expect(resolveTime("7:30pm")).toEqual({ kind: "resolved", time: "19:30" });
    expect(resolveTime("12 am")).toEqual({ kind: "resolved", time: "00:00" });
    expect(resolveTime("12 pm")).toEqual({ kind: "resolved", time: "12:00" });
    expect(resolveTime("noon")).toEqual({ kind: "resolved", time: "12:00" });
    expect(resolveTime("at 7 p.m.")).toEqual({ kind: "resolved", time: "19:00" });
  });

  it("parses unambiguous 24-hour values", () => {
    expect(resolveTime("19:00")).toEqual({ kind: "resolved", time: "19:00" });
    expect(resolveTime("07:30")).toEqual({ kind: "resolved", time: "07:30" });
    expect(resolveTime("13")).toEqual({ kind: "resolved", time: "13:00" });
  });

  it("returns ambiguous for bare hours from 1 to 12", () => {
    expect(resolveTime("7")).toEqual({
      kind: "ambiguous",
      candidates: ["07:00", "19:00"],
      reason: "am or pm",
    });
    expect(resolveTime("7:30")).toMatchObject({ kind: "ambiguous", candidates: ["07:30", "19:30"] });
    expect(resolveTime("12")).toMatchObject({ kind: "ambiguous", candidates: ["00:00", "12:00"] });
  });

  it("signals needs_time when no time was given", () => {
    expect(resolveTime(undefined)).toEqual({ kind: "needs_time" });
    expect(resolveTime("   ")).toEqual({ kind: "needs_time" });
  });

  it("flags a named time zone rather than silently ignoring it", () => {
    expect(resolveTime("7 pm PT").kind).toBe("zone_named");
    expect(resolveTime("19:00 Eastern").kind).toBe("zone_named");
  });

  it("rejects out-of-range values", () => {
    expect(resolveTime("25:00").kind).toBe("unknown");
    expect(resolveTime("7:75 pm").kind).toBe("unknown");
    expect(resolveTime("13 pm").kind).toBe("unknown");
    expect(resolveTime("soon").kind).toBe("unknown");
  });
});

describe("resolveWallTime (DST edges, America/Los_Angeles)", () => {
  it("returns a single offset on an ordinary day", () => {
    const r = resolveWallTime("2027-01-07", "19:00", LA_ZONE);
    expect(r).toEqual({
      kind: "ok",
      option: { startIso: "2027-01-07T19:00:00-08:00", offsetMinutes: -480, offsetName: "PST" },
    });
  });

  it("flags the spring-forward gap (2027-03-14 02:30 does not exist)", () => {
    expect(resolveWallTime("2027-03-14", "02:30", LA_ZONE)).toEqual({ kind: "gap" });
  });

  it("keeps the times on either side of the spring-forward gap", () => {
    expect(resolveWallTime("2027-03-14", "01:30", LA_ZONE)).toMatchObject({
      kind: "ok",
      option: { startIso: "2027-03-14T01:30:00-08:00" },
    });
    expect(resolveWallTime("2027-03-14", "03:30", LA_ZONE)).toMatchObject({
      kind: "ok",
      option: { startIso: "2027-03-14T03:30:00-07:00" },
    });
  });

  it("flags the fall-back overlap (2027-11-07 01:30 happens twice)", () => {
    const r = resolveWallTime("2027-11-07", "01:30", LA_ZONE);
    expect(r.kind).toBe("overlap");
    if (r.kind !== "overlap") return;
    expect(r.options.map((o) => o.offsetName)).toEqual(["PDT", "PST"]);
    expect(r.options.map((o) => o.startIso)).toEqual([
      "2027-11-07T01:30:00-07:00",
      "2027-11-07T01:30:00-08:00",
    ]);
  });

  it("does not flag times that occur once on fall-back day", () => {
    expect(resolveWallTime("2027-11-07", "00:30", LA_ZONE)).toMatchObject({
      kind: "ok",
      option: { startIso: "2027-11-07T00:30:00-07:00" },
    });
    expect(resolveWallTime("2027-11-07", "02:30", LA_ZONE)).toMatchObject({
      kind: "ok",
      option: { startIso: "2027-11-07T02:30:00-08:00" },
    });
  });

  it("detects the gap in another zone too (Europe/London, 2027-03-28 01:30)", () => {
    expect(resolveWallTime("2027-03-28", "01:30", "Europe/London")).toEqual({ kind: "gap" });
  });

  it("detects the overlap in a southern-hemisphere zone (Australia/Sydney, 2027-04-04 02:30)", () => {
    const r = resolveWallTime("2027-04-04", "02:30", "Australia/Sydney");
    expect(r.kind).toBe("overlap");
  });
});
