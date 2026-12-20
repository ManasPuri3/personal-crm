import type { ActionResult, PendingAction } from "../contracts";
import { D1Store } from "../messaging/d1-store";
import type { ActionRecord, AppStore, EventRecord } from "./types";

/** D1 binding subset used here (a structural superset of the messaging adapter, plus `all()`). */
export interface AppD1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      run(): Promise<{ meta: { changes: number } }>;
      first<T = Record<string, unknown>>(): Promise<T | null>;
      all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    };
  };
}

/**
 * AppStore over D1. The queue consumer (src/messaging) already holds the receipt lease and completes
 * the receipt, so receipts here only acknowledge. Actions, pending state, and events live in D1.
 */
export function createD1AppStore(db: AppD1Like, nowIso: () => string): AppStore {
  const log = new D1Store(db);
  return {
    receipts: {
      claim: async () => "claimed",
      markDone: async () => undefined,
    },
    pending: {
      async get(sender) {
        const row = await db
          .prepare("SELECT sender, kind, payload_json, version, created_at, expires_at FROM pending WHERE sender = ?")
          .bind(sender)
          .first<{ sender: string; kind: string; payload_json: string; version: number; created_at: string; expires_at: string }>();
        if (!row) return null;
        return {
          sender: row.sender,
          kind: row.kind as PendingAction["kind"],
          payload: JSON.parse(row.payload_json) as unknown,
          version: row.version,
          createdAtIso: row.created_at,
          expiresAtIso: row.expires_at,
        };
      },
      async put(p) {
        await db
          .prepare(
            "INSERT OR REPLACE INTO pending (sender, kind, payload_json, version, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .bind(p.sender, p.kind, JSON.stringify(p.payload), p.version, p.createdAtIso, p.expiresAtIso)
          .run();
      },
      async delete(sender) {
        await db.prepare("DELETE FROM pending WHERE sender = ?").bind(sender).run();
      },
    },
    actions: {
      async begin(a) {
        const r = await log.begin(a.actionId, a.jobId, a.kind, nowIso());
        if (r.started) return { state: "new" };
        return { state: "exists", row: { actionId: a.actionId, jobId: a.jobId, kind: a.kind, status: r.status } };
      },
      async finish(actionId, result: ActionResult) {
        await log.finish(actionId, result.status, result.providerId, result.detail, nowIso());
      },
      async get(actionId): Promise<ActionRecord | null> {
        const row = await db
          .prepare("SELECT action_id, job_id, kind, status, provider_id, detail FROM actions WHERE action_id = ?")
          .bind(actionId)
          .first<{ action_id: string; job_id: string; kind: string; status: string; provider_id: string | null; detail: string | null }>();
        if (!row) return null;
        return {
          actionId: row.action_id,
          jobId: row.job_id,
          kind: row.kind,
          status: row.status,
          ...(row.provider_id ? { providerId: row.provider_id } : {}),
          ...(row.detail ? { detail: row.detail } : {}),
        };
      },
    },
    events: {
      async remember(e: EventRecord) {
        await db
          .prepare("INSERT OR REPLACE INTO events (event_id, title, start_iso, end_iso, link, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(e.eventId, e.title, e.startIso, e.endIso ?? null, e.link ?? null, nowIso())
          .run();
      },
      async list() {
        const res = await db
          .prepare("SELECT event_id, title, start_iso, end_iso, link FROM events ORDER BY created_at")
          .bind()
          .all<{ event_id: string; title: string; start_iso: string; end_iso: string | null; link: string | null }>();
        return res.results.map((r) => ({
          eventId: r.event_id,
          title: r.title,
          startIso: r.start_iso,
          ...(r.end_iso ? { endIso: r.end_iso } : {}),
          ...(r.link ? { link: r.link } : {}),
        }));
      },
    },
  };
}
