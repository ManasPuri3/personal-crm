import { describe, it, expect } from "vitest";
import { Config } from "../contracts";
import { planEvent, toCalendarEventInput, type PlanInput } from "./plan";

// Synthetic inbound: Wednesday 2027-01-06 10:00 Pacific. Defaults come from Config.parse({}).
const defaults = Config.parse({});
const base: Omit<PlanInput, "title"> = {
  receivedAtIso: "2027-01-06T10:00:00-08:00",
  timeZone: "America/Los_Angeles",
  defaults: { callMinutes: defaults.callMinutes, dinnerMinutes: defaults.dinnerMinutes, otherMinutes: defaults.otherMinutes },
};

describe("planEvent: ready previews", () => {
  it("previews a dinner with the 90-minute default, weekday, date, zone, and location", () => {
    const plan = planEvent({
      ...base,
      title: "Dinner with Maya",
      kind: "dinner",
      date: "Thursday",
      time: "7 pm",
      location: "Tamarine",
    });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") return;
    expect(plan.startIso).toBe("2027-01-07T19:00:00-08:00");
    expect(plan.endIso).toBe("2027-01-07T20:30:00-08:00");
    expect(plan.durationMinutes).toBe(90);
    expect(plan.durationSource).toBe("default");
    expect(plan.preview).toBe(
      [
        "Dinner with Maya",
        "When: Thursday, January 7, 2027, 7:00 PM to 8:30 PM",
        "Time zone: America/Los_Angeles (PST)",
        "Duration: 90 min (default for dinner)",
        "Location: Tamarine",
      ].join("\n"),
    );
  });

  it("uses the 30-minute call default", () => {
    const plan = planEvent({ ...base, title: "Call with Jordan", kind: "call", date: "Friday", time: "2 pm" });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") return;
    expect(plan.durationMinutes).toBe(30);
    expect(plan.endIso).toBe("2027-01-08T14:30:00-08:00");
    expect(plan.preview).toContain("Duration: 30 min (default for call)");
    expect(plan.preview).toContain("Friday, January 8, 2027");
  });

  it("uses an explicit duration over the default and says so", () => {
    const plan = planEvent({ ...base, title: "Coffee", kind: "call", date: "tomorrow", time: "09:00", durationMinutes: 45 });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") return;
    expect(plan.durationSource).toBe("explicit");
    expect(plan.preview).toContain("Duration: 45 min (as you set it)");
  });

  it("resolves 'tomorrow' from the message timestamp", () => {
    const plan = planEvent({ ...base, title: "Dinner", kind: "dinner", date: "tomorrow", time: "19:00" });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") return;
    expect(plan.startIso.startsWith("2027-01-07T19:00")).toBe(true);
  });

  it("omits the location line when no location is given", () => {
    const plan = planEvent({ ...base, title: "Standup", date: "Friday", time: "09:30" });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") return;
    expect(plan.preview).not.toContain("Location:");
  });

  it("shows the end date when the event crosses midnight", () => {
    const plan = planEvent({ ...base, title: "Late dinner", kind: "dinner", date: "Friday", time: "11:00 pm", durationMinutes: 120 });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") return;
    expect(plan.preview).toContain("11:00 PM to 1:00 AM on Saturday, January 9, 2027");
  });
});

describe("planEvent: questions instead of guesses", () => {
  it("asks for a time when the date is known but the time is missing", () => {
    const plan = planEvent({ ...base, title: "Call with Jordan", kind: "call", date: "Friday" });
    expect(plan).toEqual({ status: "needs_time", question: "What time on Friday, January 8, 2027?" });
  });

  it("asks for a date when none was given", () => {
    const plan = planEvent({ ...base, title: "Call with Jordan", kind: "call", time: "2 pm" });
    expect(plan.status).toBe("needs_date");
  });

  it("returns ambiguous for a weekday that is today, with both candidate dates", () => {
    const plan = planEvent({ ...base, title: "Sync", date: "Wednesday", time: "9 am" });
    expect(plan.status).toBe("ambiguous");
    if (plan.status !== "ambiguous") return;
    expect(plan.question).toBe("Did you mean Wednesday, January 6, 2027 or Wednesday, January 13, 2027?");
  });

  it("returns ambiguous for a bare hour that could be am or pm", () => {
    const plan = planEvent({ ...base, title: "Dinner", kind: "dinner", date: "Friday", time: "7" });
    expect(plan.status).toBe("ambiguous");
    if (plan.status !== "ambiguous") return;
    expect(plan.question).toBe("Did you mean 7:00 AM or 7:00 PM on Friday, January 8, 2027?");
  });

  it("asks which zone when the message names one", () => {
    const plan = planEvent({ ...base, title: "Dinner", kind: "dinner", date: "Friday", time: "7 pm ET" });
    expect(plan.status).toBe("ambiguous");
  });

  it("rejects a past date instead of scheduling it", () => {
    const plan = planEvent({ ...base, title: "Old event", date: "2027-01-05", time: "19:00" });
    expect(plan.status).toBe("invalid");
  });

  it("rejects a time earlier today that has already passed", () => {
    const plan = planEvent({ ...base, title: "Breakfast", date: "today", time: "7 am" });
    expect(plan.status).toBe("invalid");
    const later = planEvent({ ...base, title: "Dinner", kind: "dinner", date: "today", time: "7 pm" });
    expect(later.status).toBe("ready");
  });

  it("rejects bad input: empty title, bad zone, bad duration", () => {
    expect(planEvent({ ...base, title: "  ", date: "Friday", time: "2 pm" }).status).toBe("invalid");
    expect(planEvent({ ...base, timeZone: "Not/AZone", title: "X", date: "Friday", time: "2 pm" }).status).toBe("invalid");
    expect(planEvent({ ...base, title: "X", date: "Friday", time: "2 pm", durationMinutes: 0 }).status).toBe("invalid");
    expect(planEvent({ ...base, title: "X", date: "Friday", time: "2 pm", durationMinutes: 1.5 }).status).toBe("invalid");
  });
});

describe("planEvent: DST edges (America/Los_Angeles)", () => {
  const dstBase = { ...base, receivedAtIso: "2027-03-10T10:00:00-08:00" };

  it("asks for another time when the local time is in the spring-forward gap", () => {
    const plan = planEvent({ ...dstBase, title: "Call", kind: "call", date: "2027-03-14", time: "2:30 am" });
    expect(plan.status).toBe("needs_time");
    if (plan.status !== "needs_time") return;
    expect(plan.question).toBe(
      "2:30 AM does not exist on Sunday, March 14, 2027 in America/Los_Angeles because clocks jump forward. What time should I use?",
    );
  });

  it("computes the end by elapsed time across spring-forward (1:30 am + 90 min = 4:00 am PDT)", () => {
    const plan = planEvent({ ...dstBase, title: "Dinner", kind: "dinner", date: "2027-03-14", time: "1:30 am" });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") return;
    expect(plan.startIso).toBe("2027-03-14T01:30:00-08:00");
    expect(plan.endIso).toBe("2027-03-14T04:00:00-07:00");
    expect(Date.parse(plan.endIso) - Date.parse(plan.startIso)).toBe(90 * 60_000);
  });

  it("asks which instant when the local time repeats on fall-back day", () => {
    const plan = planEvent({ ...dstBase, title: "Call", kind: "call", date: "2027-11-07", time: "1:30 am" });
    expect(plan.status).toBe("ambiguous");
    if (plan.status !== "ambiguous") return;
    expect(plan.question).toBe(
      "1:30 AM happens twice on Sunday, November 7, 2027 in America/Los_Angeles. Which one: 1:30 AM PDT or 1:30 AM PST?",
    );
  });

  it("computes the end by elapsed time across fall-back (12:30 am PDT + 90 min = 1:00 am PST)", () => {
    // PDT ends at 02:00 PDT (09:00Z), which is 01:00 PST. The 90 elapsed minutes cross the repeated hour.
    const plan = planEvent({ ...dstBase, title: "Dinner", kind: "dinner", date: "2027-11-07", time: "12:30 am" });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") return;
    expect(plan.startIso).toBe("2027-11-07T00:30:00-07:00");
    expect(plan.endIso).toBe("2027-11-07T01:00:00-08:00");
    expect(Date.parse(plan.endIso) - Date.parse(plan.startIso)).toBe(90 * 60_000);
  });

  it("previews the correct PST label for a winter event", () => {
    const plan = planEvent({ ...dstBase, title: "Dinner", kind: "dinner", date: "2027-12-01", time: "7 pm" });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") return;
    expect(plan.preview).toContain("Time zone: America/Los_Angeles (PST)");
  });
});

describe("toCalendarEventInput", () => {
  it("builds connector input from a ready plan with the stable event ID", () => {
    const plan = planEvent({ ...base, title: "Dinner with Maya", kind: "dinner", date: "Thursday", time: "7 pm", location: "Tamarine" });
    if (plan.status !== "ready") throw new Error("expected ready");
    expect(toCalendarEventInput(plan, "pcrmsynthetic0001")).toEqual({
      eventId: "pcrmsynthetic0001",
      title: "Dinner with Maya",
      startIso: "2027-01-07T19:00:00-08:00",
      endIso: "2027-01-07T20:30:00-08:00",
      timeZone: "America/Los_Angeles",
      location: "Tamarine",
    });
  });

  it("omits location when the plan has none", () => {
    const plan = planEvent({ ...base, title: "Standup", date: "Friday", time: "09:30" });
    if (plan.status !== "ready") throw new Error("expected ready");
    expect(toCalendarEventInput(plan, "pcrmsynthetic0002")).not.toHaveProperty("location");
  });
});
