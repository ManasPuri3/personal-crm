import { DateTime } from "luxon";
import type { Budget, Config } from "../contracts";

/**
 * Minimal SQL surface the budget needs. Returns the number of rows changed.
 * Wire to D1 with d1Storage(env.DB); tests use node:sqlite.
 */
export interface SqlStorage {
  run(sql: string, params: readonly unknown[]): Promise<number>;
}

/** Structural subset of the Cloudflare D1 binding API (UNVERIFIED against the live binding types). */
export interface D1LikeStatement {
  bind(...values: unknown[]): { run(): Promise<{ meta?: { changes?: number } }> };
}
export interface D1Like {
  prepare(sql: string): D1LikeStatement;
}

export function d1Storage(db: D1Like): SqlStorage {
  return {
    async run(sql, params) {
      const res = await db.prepare(sql).bind(...params).run();
      return res.meta?.changes ?? 0;
    },
  };
}

export interface BudgetLimits {
  dailyCalls: number;
  monthlyTokens: number;
  /** 0 means the model is disabled. Only a configured, verified allowance enables it. */
  lifetimeTokens: number;
}

/** Map the shared Config keys onto budget limits. */
export function budgetLimitsFrom(config: Pick<Config, "modelCallsPerDay" | "modelTokensPerMonth" | "modelTokensLifetime">): BudgetLimits {
  return {
    dailyCalls: config.modelCallsPerDay,
    monthlyTokens: config.modelTokensPerMonth,
    lifetimeTokens: config.modelTokensLifetime,
  };
}

type Scope = "model_calls" | "model_tokens";
const LIFETIME = "lifetime";

interface OpenReservation {
  day: string;
  month: string;
  tokens: number;
}

/**
 * Budget on budget(scope, period, used) rows (see migrations/0001_init.sql).
 *
 * reserve(tokens) takes one daily call plus `tokens` from the monthly and lifetime
 * token counters. Each counter is a single conditional UPDATE (check and increment
 * in one statement). If a later counter fails, earlier increments are undone. A crash
 * between steps over-counts, which fails closed.
 *
 * record(actual) must follow a successful reserve on the same instance (one instance
 * per job). actual === null keeps the full reservation. A number refunds or adds the
 * difference to the token counters. The call count is never refunded.
 */
export class D1Budget implements Budget {
  private open: OpenReservation | null = null;

  constructor(
    private readonly storage: SqlStorage,
    private readonly limits: BudgetLimits,
    private readonly timeZone: string,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private periods(): { day: string; month: string } {
    const now = DateTime.fromJSDate(this.clock(), { zone: this.timeZone });
    return { day: `day:${now.toFormat("yyyy-LL-dd")}`, month: `month:${now.toFormat("yyyy-LL")}` };
  }

  private async ensureRows(scope: Scope, period: string): Promise<void> {
    await this.storage.run("INSERT OR IGNORE INTO budget (scope, period, used) VALUES (?, ?, 0)", [scope, period]);
  }

  /** Atomic check-and-add: succeeds only if used + delta <= cap. */
  private async tryAdd(scope: Scope, period: string, delta: number, cap: number): Promise<boolean> {
    await this.ensureRows(scope, period);
    const changed = await this.storage.run(
      "UPDATE budget SET used = used + ? WHERE scope = ? AND period = ? AND used + ? <= ?",
      [delta, scope, period, delta, cap],
    );
    return changed === 1;
  }

  private async add(scope: Scope, period: string, delta: number): Promise<void> {
    await this.storage.run("UPDATE budget SET used = used + ? WHERE scope = ? AND period = ?", [delta, scope, period]);
  }

  async reserve(tokens: number): Promise<boolean> {
    if (this.open) throw new Error("reserve() called before record() for the previous reservation");
    if (!Number.isInteger(tokens) || tokens <= 0) return false;
    // Lifetime allowance of 0 means the model is disabled. Fail before touching storage.
    if (this.limits.lifetimeTokens <= 0) return false;

    const { day, month } = this.periods();

    if (!(await this.tryAdd("model_calls", day, 1, this.limits.dailyCalls))) return false;

    if (!(await this.tryAdd("model_tokens", month, tokens, this.limits.monthlyTokens))) {
      await this.add("model_calls", day, -1);
      return false;
    }

    if (!(await this.tryAdd("model_tokens", LIFETIME, tokens, this.limits.lifetimeTokens))) {
      await this.add("model_tokens", month, -tokens);
      await this.add("model_calls", day, -1);
      return false;
    }

    this.open = { day, month, tokens };
    return true;
  }

  async record(actualTokens: number | null): Promise<void> {
    const open = this.open;
    if (!open) return;
    this.open = null;
    if (actualTokens === null) return; // unknown usage: keep the reservation
    if (!Number.isFinite(actualTokens) || actualTokens < 0) return; // treat as unknown
    const delta = Math.round(actualTokens) - open.tokens;
    if (delta === 0) return;
    await this.add("model_tokens", open.month, delta);
    await this.add("model_tokens", LIFETIME, delta);
  }
}
