import { describe, it, expect } from "vitest";
import { resolveDateText, resolveTimeText, isValidYmd, isValidHm } from "../dates";
import { MODEL_JSON_SCHEMA, ModelOutput } from "../model-io";

// 2027-01-05 is a Tuesday in America/Los_Angeles.
const TUE = "2027-01-05T10:00:00-08:00";
const ZONE = "America/Los_Angeles";

describe("date resolution", () => {
  it.each([
    ["2027-01-07", "2027-01-07"],
    ["today", "2027-01-05"],
    ["tomorrow", "2027-01-06"],
    ["Friday", "2027-01-08"],
    ["fri", "2027-01-08"],
    ["  Thursday  ", "2027-01-07"],
    ["Tuesday", "2027-01-05"], // same weekday means today
    ["next Friday", "2027-01-08"],
    ["next Tuesday", "2027-01-12"], // "next" on the same weekday means a week out
    ["Monday", "2027-01-11"],
  ])("resolves %j", (input, expected) => {
    expect(resolveDateText(input, TUE, ZONE)).toBe(expected);
  });

  it.each([["2027-02-30"], ["sometime"], ["next"], ["fortnight"], [""], [null], [undefined]])("returns undefined for %j", (input) => {
    expect(resolveDateText(input as string | null | undefined, TUE, ZONE)).toBeUndefined();
  });

  it("uses the configured zone for 'today' near midnight UTC", () => {
    // 2027-01-06T02:00Z is still 2027-01-05 in Los Angeles.
    expect(resolveDateText("today", "2027-01-06T02:00:00Z", ZONE)).toBe("2027-01-05");
  });

  it("rejects impossible calendar dates", () => {
    expect(isValidYmd("2027-02-29")).toBe(false);
    expect(isValidYmd("2028-02-29")).toBe(true);
    expect(isValidYmd("2027-1-5")).toBe(false);
  });
});

describe("time resolution", () => {
  it.each([
    ["19:00", "19:00"],
    ["7 pm", "19:00"],
    ["7pm", "19:00"],
    ["7:30 PM", "19:30"],
    ["7:30 p.m.", "19:30"],
    ["12 am", "00:00"],
    ["12 pm", "12:00"],
    ["noon", "12:00"],
    ["9:05am", "09:05"],
  ])("resolves %j", (input, expected) => {
    expect(resolveTimeText(input)).toBe(expected);
  });

  it.each([["7"], ["25:00"], ["13 pm"], ["7:61 pm"], ["later"], [""], [null], [undefined]])("leaves %j unresolved", (input) => {
    expect(resolveTimeText(input as string | null | undefined)).toBeUndefined();
  });

  it("validates HH:MM", () => {
    expect(isValidHm("23:59")).toBe(true);
    expect(isValidHm("24:00")).toBe(false);
    expect(isValidHm("9:00")).toBe(false);
  });
});

describe("model schema consistency", () => {
  it("the JSON schema lists exactly the keys the zod validator accepts", () => {
    const schemaKeys = Object.keys(MODEL_JSON_SCHEMA.properties).sort();
    const zodKeys = Object.keys(ModelOutput.shape).sort();
    expect(schemaKeys).toEqual(zodKeys);
    expect([...MODEL_JSON_SCHEMA.required].sort()).toEqual(zodKeys);
    expect(MODEL_JSON_SCHEMA.additionalProperties).toBe(false);
  });
});
