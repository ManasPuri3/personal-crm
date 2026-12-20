import type { ActionStatus } from "../contracts";
import type { ActionLog, ReceiptStore } from "./ports";

/**
 * Minimal structural subset of the D1 binding used here. The Worker passes the real `env.DB`;
 * tests pass an adapter over node:sqlite running the real migration.
 */
export interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      run(): Promise<{ meta: { changes: number } }>;
      first<T = Record<string, unknown>>(): Promise<T | null>;
    };
  };
}

/** Lease duration for a claimed receipt. A crashed consumer's lease expires after this. */
export const LEASE_MS = 2 * 60 * 1000;

export function leaseUntilIso(nowIso: string, leaseMs: number = LEASE_MS): string {
  return new Date(Date.parse(nowIso) + leaseMs).toISOString();
}

/** Receipts and actions backed by D1. Every write is a single conditional statement. */
export class D1Store implements ReceiptStore, ActionLog {
  constructor(private readonly db: D1Like) {}

  async insertIfNew(providerMessageId: string, receivedAtIso: string, body: string): Promise<boolean> {
    const res = await this.db
      .prepare("INSERT OR IGNORE INTO receipts (provider_msg_id, received_at, body, status) VALUES (?, ?, ?, 'queued')")
      .bind(providerMessageId, receivedAtIso, body)
      .run();
    return res.meta.changes === 1;
  }

  async remove(providerMessageId: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM receipts WHERE provider_msg_id = ? AND status = 'queued'")
      .bind(providerMessageId)
      .run();
  }

  async claim(providerMessageId: string, owner: string, nowIso: string, leaseUntil: string): Promise<boolean> {
    const res = await this.db
      .prepare(
        "UPDATE receipts SET status = 'claimed', lease_owner = ?, lease_expires_at = ? " +
          "WHERE provider_msg_id = ? AND (status = 'queued' OR (status = 'claimed' AND lease_expires_at < ?))",
      )
      .bind(owner, leaseUntil, providerMessageId, nowIso)
      .run();
    return res.meta.changes === 1;
  }

  async release(providerMessageId: string, owner: string): Promise<void> {
    await this.db
      .prepare(
        "UPDATE receipts SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL " +
          "WHERE provider_msg_id = ? AND status = 'claimed' AND lease_owner = ?",
      )
      .bind(providerMessageId, owner)
      .run();
  }

  async complete(providerMessageId: string): Promise<void> {
    await this.db
      .prepare(
        "UPDATE receipts SET status = 'done', body = NULL, lease_owner = NULL, lease_expires_at = NULL " +
          "WHERE provider_msg_id = ?",
      )
      .bind(providerMessageId)
      .run();
  }

  /**
   * Expiry for raw inbound bodies: clears the stored text of any receipt that never completed and is older
   * than the cutoff. Completed receipts were already cleared. Returns how many bodies were cleared.
   */
  async purgeStaleBodies(cutoffIso: string): Promise<number> {
    const res = await this.db
      .prepare("UPDATE receipts SET body = NULL WHERE body IS NOT NULL AND status != 'done' AND received_at < ?")
      .bind(cutoffIso)
      .run();
    return res.meta.changes;
  }

  async status(providerMessageId: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT status FROM receipts WHERE provider_msg_id = ?")
      .bind(providerMessageId)
      .first<{ status: string }>();
    return row ? row.status : null;
  }

  async begin(
    actionId: string,
    jobId: string,
    kind: string,
    nowIso: string,
  ): Promise<{ started: true } | { started: false; status: ActionStatus | "executing" }> {
    const inserted = await this.db
      .prepare(
        "INSERT OR IGNORE INTO actions (action_id, job_id, kind, status, updated_at) VALUES (?, ?, ?, 'executing', ?)",
      )
      .bind(actionId, jobId, kind, nowIso)
      .run();
    if (inserted.meta.changes === 1) return { started: true };

    // Only a definitively-not-sent failure may be attempted again.
    const reclaimed = await this.db
      .prepare("UPDATE actions SET status = 'executing', updated_at = ? WHERE action_id = ? AND status = 'failed'")
      .bind(nowIso, actionId)
      .run();
    if (reclaimed.meta.changes === 1) return { started: true };

    const row = await this.db
      .prepare("SELECT status FROM actions WHERE action_id = ?")
      .bind(actionId)
      .first<{ status: string }>();
    const status = (row?.status ?? "executing") as ActionStatus | "executing";
    return { started: false, status };
  }

  async finish(
    actionId: string,
    status: ActionStatus,
    providerId: string | undefined,
    detail: string,
    nowIso: string,
  ): Promise<void> {
    await this.db
      .prepare("UPDATE actions SET status = ?, provider_id = ?, detail = ?, updated_at = ? WHERE action_id = ?")
      .bind(status, providerId ?? null, detail.slice(0, 200), nowIso, actionId)
      .run();
  }
}
