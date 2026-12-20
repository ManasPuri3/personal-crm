import type { ActionResult } from "../contracts";
import {
  callSafe,
  DEFAULT_RETRY,
  defaultSleep,
  wrapFetch,
  type HttpDeps,
  type RetryPolicy,
} from "./http";
import { arrayOf, asRecord, asString, isIsoDate, isSafeRef } from "./util";

export const AIRTABLE_BASE_URL = "https://api.airtable.com/v0";
export const FOLLOWUPS_TABLE = "Follow-ups";
export const DEFAULT_AIRTABLE_MONTHLY_CAP = 800;
/** UNVERIFIED: field names must match the Follow-ups table the owner creates. */
export const FOLLOWUP_FIELDS = {
  actionKey: "Action Key",
  attioContact: "Attio Contact",
  task: "Task",
  dueDate: "Due Date",
  status: "Status",
  updatedAt: "Updated At",
} as const;

/** Counts every Airtable HTTP attempt. reserve() returns false once the cap is reached. */
export interface CallCounter {
  reserve(): Promise<boolean>;
}

/** In-memory monthly counter (UTC month). The lead can inject a D1-backed counter instead. */
export function createMonthlyCallCounter(opts: { cap: number; now?: () => Date }): CallCounter & { used(): number } {
  if (!Number.isInteger(opts.cap) || opts.cap < 0) throw new Error("cap must be a non-negative integer");
  const now = opts.now ?? (() => new Date());
  const monthKey = () => now().toISOString().slice(0, 7);
  const counts = new Map<string, number>();
  return {
    async reserve() {
      const key = monthKey();
      const used = counts.get(key) ?? 0;
      if (used >= opts.cap) return false;
      counts.set(key, used + 1);
      return true;
    },
    used() {
      return counts.get(monthKey()) ?? 0;
    },
  };
}

export interface AirtableOptions {
  token: string;
  baseId: string;
  tableName?: string;
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** Injected counter. If omitted, an in-memory counter with monthlyCap is used. */
  callCounter?: CallCounter;
  monthlyCap?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export class AirtableClient {
  private readonly deps: HttpDeps;
  private readonly token: string;
  private readonly url: string;
  private readonly now: () => Date;
  private readonly counter: CallCounter;

  constructor(opts: AirtableOptions) {
    if (!opts.token) throw new Error("Airtable token is required");
    if (!opts.baseId) throw new Error("Airtable baseId is required");
    this.token = opts.token;
    this.now = opts.now ?? (() => new Date());
    const base = (opts.baseUrl ?? AIRTABLE_BASE_URL).replace(/\/$/, "");
    this.url = `${base}/${encodeURIComponent(opts.baseId)}/${encodeURIComponent(opts.tableName ?? FOLLOWUPS_TABLE)}`;
    this.deps = {
      fetch: wrapFetch(opts.fetch),
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      retry: { ...DEFAULT_RETRY, ...opts.retry },
      sleep: opts.sleep ?? defaultSleep,
    };
    this.counter =
      opts.callCounter ?? createMonthlyCallCounter({ cap: opts.monthlyCap ?? DEFAULT_AIRTABLE_MONTHLY_CAP, now: this.now });
  }

  /**
   * Upserts one follow-up keyed on the stable action key. A changed due date updates the same record.
   * The upsert is idempotent, so it is the only write that is retried.
   */
  async upsertFollowUp(f: {
    actionKey: string;
    attioId: string;
    task: string;
    dueDate?: string;
  }): Promise<ActionResult> {
    const base = { actionId: f.actionKey, kind: "airtable_upsert" };
    if (!isSafeRef(f.actionKey)) return { ...base, status: "failed", detail: "invalid action key" };
    if (!f.attioId.trim() || !f.task.trim()) return { ...base, status: "failed", detail: "attio id and task are required" };
    if (f.dueDate !== undefined && !isIsoDate(f.dueDate)) {
      return { ...base, status: "failed", detail: "due date must be a real YYYY-MM-DD date" };
    }

    const fields: Record<string, string> = {
      [FOLLOWUP_FIELDS.actionKey]: f.actionKey,
      [FOLLOWUP_FIELDS.attioContact]: f.attioId.trim(),
      [FOLLOWUP_FIELDS.task]: f.task.trim(),
      [FOLLOWUP_FIELDS.updatedAt]: this.now().toISOString(),
    };
    // An omitted due date leaves the stored date unchanged (Airtable merges only sent fields).
    if (f.dueDate !== undefined) fields[FOLLOWUP_FIELDS.dueDate] = f.dueDate;

    const out = await callSafe(
      this.deps,
      {
        method: "PATCH",
        url: this.url,
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          performUpsert: { fieldsToMergeOn: [FOLLOWUP_FIELDS.actionKey] },
          records: [{ fields }],
        }),
      },
      () => this.counter.reserve(),
    );

    if (out.kind === "ok") {
      // UNVERIFIED response shape: records[], createdRecords[], updatedRecords[] of record ids.
      const rec = asRecord(out.json) ?? {};
      const created = arrayOf(rec.createdRecords).map(asString).filter((s): s is string => s !== undefined);
      const updated = arrayOf(rec.updatedRecords).map(asString).filter((s): s is string => s !== undefined);
      const providerId =
        asString(asRecord(arrayOf(rec.records)[0])?.id) ?? created[0] ?? updated[0];
      if (created.length === 0) {
        // Status is never sent on update, so a completed task is not reopened by a deadline change.
        return { ...base, status: "succeeded", providerId, detail: "follow-up updated in place (same action key)" };
      }
      // New record: set the initial Status once. Setting a fixed value is safe to retry.
      const set = await callSafe(
        this.deps,
        {
          method: "PATCH",
          url: `${this.url}/${created[0]}`,
          headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ fields: { [FOLLOWUP_FIELDS.status]: "Open" } }),
        },
        () => this.counter.reserve(),
      );
      const detail = set.kind === "ok" ? "follow-up created" : "follow-up created, but its Status could not be set to Open";
      return { ...base, status: "succeeded", providerId, detail };
    }
    if (out.kind === "rejected") {
      return {
        ...base,
        status: "failed",
        detail: `Airtable rejected upsert (status ${out.status}); check base, table, and field names`,
      };
    }
    if (out.kind === "exhausted") {
      return {
        ...base,
        status: "uncertain",
        detail: "upsert outcome unknown after retries; re-running with the same action key is safe",
      };
    }
    if (out.kind === "blocked") {
      if (out.sent) {
        return { ...base, status: "uncertain", detail: "monthly cap reached mid-retry; earlier attempt may have applied" };
      }
      return { ...base, status: "failed", detail: "monthly Airtable call cap reached; no request sent" };
    }
    return { ...base, status: "failed", detail: "unexpected upsert outcome" };
  }
}
