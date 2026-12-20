import { describe, it, expect, beforeEach } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { D1Budget, d1Storage, budgetLimitsFrom, type BudgetLimits } from "../budget";
import { openDb, fakeD1, usedOf } from "./helpers";
import { Config } from "../../contracts";

const DAY = "day:2027-01-05";
const MONTH = "month:2027-01";
const LIFE = "lifetime";

function make(db: DatabaseSync, limits: Partial<BudgetLimits> = {}, clockIso = "2027-01-05T10:00:00-08:00") {
  const full: BudgetLimits = { dailyCalls: 10, monthlyTokens: 20000, lifetimeTokens: 1_000_000, ...limits };
  const budget = new D1Budget(d1Storage(fakeD1(db)), full, "America/Los_Angeles", () => new Date(clockIso));
  return { budget, full };
}

describe("D1Budget", () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = openDb();
  });

  it("reserves one call and the token amount, then keeps it when usage is unknown", async () => {
    const { budget } = make(db);
    expect(await budget.reserve(500)).toBe(true);
    expect(usedOf(db, "model_calls", DAY)).toBe(1);
    expect(usedOf(db, "model_tokens", MONTH)).toBe(500);
    expect(usedOf(db, "model_tokens", LIFE)).toBe(500);
    await budget.record(null);
    expect(usedOf(db, "model_calls", DAY)).toBe(1);
    expect(usedOf(db, "model_tokens", MONTH)).toBe(500);
    expect(usedOf(db, "model_tokens", LIFE)).toBe(500);
  });

  it("refunds the difference when actual usage is lower than the reservation", async () => {
    const { budget } = make(db);
    await budget.reserve(500);
    await budget.record(320);
    expect(usedOf(db, "model_calls", DAY)).toBe(1);
    expect(usedOf(db, "model_tokens", MONTH)).toBe(320);
    expect(usedOf(db, "model_tokens", LIFE)).toBe(320);
  });

  it("adds the difference when actual usage exceeds the reservation", async () => {
    const { budget } = make(db);
    await budget.reserve(500);
    await budget.record(610);
    expect(usedOf(db, "model_tokens", MONTH)).toBe(610);
  });

  it("enforces the daily call cap atomically under concurrent reserves", async () => {
    // Each reserve uses its own budget instance, as separate jobs would.
    const results = await Promise.all(
      Array.from({ length: 15 }, () => make(db, { dailyCalls: 10 }).budget.reserve(100)),
    );
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(usedOf(db, "model_calls", DAY)).toBe(10);
    expect(usedOf(db, "model_tokens", MONTH)).toBe(1000);
  });

  it("enforces the monthly token cap and undoes the call increment on failure", async () => {
    const { budget } = make(db, { monthlyTokens: 1000 });
    expect(await budget.reserve(900)).toBe(true);
    await budget.record(900);
    expect(await budget.reserve(200)).toBe(false);
    expect(usedOf(db, "model_calls", DAY)).toBe(1); // the failed reserve's call was rolled back
    expect(usedOf(db, "model_tokens", MONTH)).toBe(900);
    expect(usedOf(db, "model_tokens", LIFE)).toBe(900);
  });

  it("treats a lifetime allowance of 0 as model disabled, with no writes", async () => {
    const { budget } = make(db, { lifetimeTokens: 0 });
    expect(await budget.reserve(100)).toBe(false);
    const rows = db.prepare("SELECT COUNT(*) AS n FROM budget").get() as { n: number };
    expect(rows.n).toBe(0);
  });

  it("enforces the lifetime allowance and rolls back both earlier counters", async () => {
    const { budget } = make(db, { lifetimeTokens: 300 });
    expect(await budget.reserve(200)).toBe(true);
    await budget.record(200);
    expect(await budget.reserve(200)).toBe(false);
    expect(usedOf(db, "model_calls", DAY)).toBe(1);
    expect(usedOf(db, "model_tokens", MONTH)).toBe(200);
    expect(usedOf(db, "model_tokens", LIFE)).toBe(200);
  });

  it("rejects non-positive or non-integer reservations without writing", async () => {
    const { budget } = make(db);
    expect(await budget.reserve(0)).toBe(false);
    expect(await budget.reserve(-5)).toBe(false);
    expect(await budget.reserve(1.5)).toBe(false);
    const rows = db.prepare("SELECT COUNT(*) AS n FROM budget").get() as { n: number };
    expect(rows.n).toBe(0);
  });

  it("uses a new daily row when the local day changes", async () => {
    const { budget: b1 } = make(db, { dailyCalls: 1 });
    expect(await b1.reserve(10)).toBe(true);
    await b1.record(10);
    const { budget: b2 } = make(db, { dailyCalls: 1 }, "2027-01-06T10:00:00-08:00");
    expect(await b2.reserve(10)).toBe(true);
    expect(usedOf(db, "model_calls", "day:2027-01-06")).toBe(1);
  });

  it("refuses a second reserve before record() on the same instance", async () => {
    const { budget } = make(db);
    expect(await budget.reserve(10)).toBe(true);
    await expect(budget.reserve(10)).rejects.toThrow(/record\(\)/);
  });

  it("record() without an open reservation is a no-op", async () => {
    const { budget } = make(db);
    await budget.record(50);
    const rows = db.prepare("SELECT COUNT(*) AS n FROM budget").get() as { n: number };
    expect(rows.n).toBe(0);
  });

  it("maps shared Config keys to limits with safe defaults", () => {
    const c = Config.parse({});
    expect(budgetLimitsFrom(c)).toEqual({ dailyCalls: 10, monthlyTokens: 20000, lifetimeTokens: 0 });
  });
});
