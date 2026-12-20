import { describe, it, expect } from "vitest";
import fixtures from "../fixtures/token-eval.synthetic.json";
import { buildRequestBody, estimateInputTokens, preflightReservation, PendingHint } from "../model-io";
import { LIMITS } from "../config";

/**
 * Token-estimate eval over synthetic fixtures. These are preflight estimates (chars / 3),
 * not measured tokens. Measured usage is UNVERIFIED until an owner-approved live check
 * records it. The assertions guard the estimator and prompt size against regressions.
 */
type Fixture = { id: string; category: string; text: string; pending?: unknown };
const cases = fixtures as Fixture[];

function bodyFor(f: Fixture) {
  const hint = f.pending === undefined ? undefined : PendingHint.parse(f.pending);
  return buildRequestBody({ model: "gpt-6-luna", message: f.text, pending: hint });
}

describe("token-estimate eval (synthetic fixtures)", () => {
  it("has unique ids and synthetic-only fixture text", () => {
    const ids = cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of cases) {
      expect(c.text.length).toBeLessThanOrEqual(LIMITS.maxInboundChars);
      expect(c.text).not.toMatch(/\+1\d{10}|@(gmail|yahoo|outlook)\./i);
    }
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s: preflight estimate is positive and covers the message", (_id, c) => {
    const body = bodyFor(c);
    const est = estimateInputTokens(body);
    // Lower bound: at least one token per word of the message alone.
    const words = c.text.split(/\s+/).filter(Boolean).length;
    expect(est).toBeGreaterThanOrEqual(words);
    expect(preflightReservation(body)).toBe(est + LIMITS.maxOutputTokens);
  });

  it("fixed overhead (instruction plus schema) stays under 1000 estimated tokens", () => {
    const overhead = estimateInputTokens(buildRequestBody({ model: "gpt-6-luna", message: "" }));
    expect(overhead).toBeLessThan(1000);
  });

  it("worst-case 1500-character message still fits one reservation inside the monthly default", () => {
    const worst: Fixture = { id: "worst", category: "boundary", text: "a".repeat(LIMITS.maxInboundChars) };
    const reservation = preflightReservation(bodyFor(worst));
    expect(reservation).toBeLessThan(20000);
  });

  it("the estimate grows with message length", () => {
    const short = estimateInputTokens(bodyFor({ id: "s", category: "x", text: "hi" }));
    const long = estimateInputTokens(bodyFor({ id: "l", category: "x", text: "hi ".repeat(300) }));
    expect(long).toBeGreaterThan(short);
  });
});
