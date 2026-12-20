import { describe, it, expect } from "vitest";
import { eventIdForAction, isValidGoogleEventId, toBase32Hex } from "./ids";

const enc = (s: string) => new TextEncoder().encode(s);

describe("toBase32Hex", () => {
  // RFC 4648 section 10 base32hex test vectors (no padding).
  it.each([
    ["", ""],
    ["f", "co"],
    ["fo", "cpng"],
    ["foo", "cpnmu"],
    ["foob", "cpnmuog"],
    ["fooba", "cpnmuoj1"],
    ["foobar", "cpnmuoj1e8"],
  ])("encodes %j as %j", (input, expected) => {
    expect(toBase32Hex(enc(input))).toBe(expected);
  });
});

describe("isValidGoogleEventId", () => {
  it("accepts base32hex IDs between 5 and 1024 characters", () => {
    expect(isValidGoogleEventId("abcde")).toBe(true);
    expect(isValidGoogleEventId("0123456789vvvvv")).toBe(true);
    expect(isValidGoogleEventId("a".repeat(1024))).toBe(true);
  });
  it("rejects wrong length, uppercase, w-z, and punctuation", () => {
    expect(isValidGoogleEventId("abcd")).toBe(false);
    expect(isValidGoogleEventId("a".repeat(1025))).toBe(false);
    expect(isValidGoogleEventId("ABCDE")).toBe(false);
    expect(isValidGoogleEventId("wxyz1")).toBe(false);
    expect(isValidGoogleEventId("abc-d")).toBe(false);
    expect(isValidGoogleEventId("")).toBe(false);
  });
});

describe("eventIdForAction", () => {
  it("is deterministic for the same action ID", async () => {
    const a = await eventIdForAction("act-synthetic-001");
    const b = await eventIdForAction("act-synthetic-001");
    expect(a).toBe(b);
  });
  it("differs across action IDs", async () => {
    const a = await eventIdForAction("act-synthetic-001");
    const b = await eventIdForAction("act-synthetic-002");
    expect(a).not.toBe(b);
  });
  it("always yields a Google-valid base32hex ID", async () => {
    for (const actionId of ["x", "act-synthetic-003", "2f0c-uuid-like-value-0000000000000000"]) {
      const id = await eventIdForAction(actionId);
      expect(isValidGoogleEventId(id)).toBe(true);
      expect(id.startsWith("pcrm")).toBe(true);
    }
  });
  it("rejects an empty action ID", async () => {
    await expect(eventIdForAction("   ")).rejects.toThrow();
  });
});
