import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DatabaseSync as Db, SQLInputValue } from "node:sqlite";
import { handleInbound } from "../src/app";
import { createD1AppStore, type AppD1Like } from "../src/app/d1-store";
import { buildWorld, inbound } from "../demo/mocks";
import { TEXT } from "../demo/synthetic";

// Runs the app against the real migrations (0001 + 0002) on SQLite, so the D1 SQL is exercised for real.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => Db };

function open(): Db {
  const db = new DatabaseSync(":memory:");
  for (const f of ["migrations/0001_init.sql", "migrations/0002_events_end.sql"]) db.exec(readFileSync(f, "utf8"));
  return db;
}

function asD1(db: Db): AppD1Like {
  return {
    prepare: (sql: string) => ({
      bind: (...v: unknown[]) => {
        const p = v as SQLInputValue[];
        return {
          run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...p).changes) } }),
          first: async <T>() => (db.prepare(sql).get(...p) as T | undefined) ?? null,
          all: async <T>() => ({ results: db.prepare(sql).all(...p) as T[] }),
        };
      },
    }),
  };
}

function setup() {
  const w = buildWorld();
  const db = open();
  const deps = { ...w, store: createD1AppStore(asD1(db), () => w.clock.nowIso()) };
  return { w, db, deps };
}

describe("app on real D1 SQL", () => {
  it("dinner -> yes -> reschedule -> yes edits the same event and keeps its duration", async () => {
    const { w, db, deps } = setup();
    await handleInbound(deps, inbound(w, TEXT.dinnerThursday));
    await handleInbound(deps, inbound(w, TEXT.yes));
    const id = w.calendar.createCalls[0]?.eventId;
    await handleInbound(deps, inbound(w, TEXT.moveDinner));
    await handleInbound(deps, inbound(w, TEXT.yes));
    expect(w.calendar.createCalls).toHaveLength(1);
    expect(w.calendar.updateCalls[0]?.eventId).toBe(id);
    const ev = w.calendar.events.get(id ?? "");
    expect(Date.parse(ev?.endIso ?? "") - Date.parse(ev?.startIso ?? "")).toBe(90 * 60_000);
    expect(db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM pending").get()).toEqual({ n: 0 });
  });

  it("a distinct second yes after the event exists creates nothing more", async () => {
    const { w, deps } = setup();
    await handleInbound(deps, inbound(w, TEXT.dinnerThursday));
    await handleInbound(deps, inbound(w, TEXT.yes));
    await handleInbound(deps, inbound(w, TEXT.yes));
    expect(w.calendar.createCalls).toHaveLength(1);
  });

  it("an uncertain calendar create is recorded as uncertain and never retried by a later yes", async () => {
    const { w, db, deps } = setup();
    await handleInbound(deps, inbound(w, TEXT.dinnerThursday));
    w.faults.inject("calendar.create", "uncertain");
    await handleInbound(deps, inbound(w, TEXT.yes));
    await handleInbound(deps, inbound(w, TEXT.yes));
    expect(w.calendar.createCalls).toHaveLength(1);
    expect(db.prepare("SELECT status FROM actions WHERE kind = 'calendar_create'").get()).toEqual({ status: "uncertain" });
  });

  it("typed note writes one note and one task with zero model calls, and stores no message text", async () => {
    const { w, db, deps } = setup();
    await handleInbound(deps, inbound(w, TEXT.typedNote));
    expect(w.crm.notes).toHaveLength(1);
    expect(w.crm.tasks).toHaveLength(1);
    expect(w.extractor.calls).toHaveLength(0);
    const dump = JSON.stringify([
      db.prepare("SELECT * FROM actions").all(),
      db.prepare("SELECT * FROM pending").all(),
      db.prepare("SELECT * FROM events").all(),
    ]);
    expect(dump).not.toContain("Met at the AI meetup");
  });
});

describe("raw inbound body expiry", () => {
  it("clears bodies of unfinished receipts older than the cutoff and leaves fresh ones", async () => {
    const { D1Store } = await import("../src/messaging/d1-store");
    const db = open();
    const store = new D1Store(asD1(db) as never);
    await store.insertIfNew("old_unfinished", "2027-01-01T00:00:00.000Z", "private text A");
    await store.insertIfNew("fresh_unfinished", "2027-01-05T09:00:00.000Z", "private text B");
    await store.insertIfNew("old_done", "2027-01-01T00:00:00.000Z", "private text C");
    await store.complete("old_done"); // completion already clears the body
    const cleared = await store.purgeStaleBodies("2027-01-04T00:00:00.000Z");
    expect(cleared).toBe(1);
    const body = (id: string) => (db.prepare("SELECT body FROM receipts WHERE provider_msg_id = ?").get(id) as { body: string | null }).body;
    expect(body("old_unfinished")).toBeNull();
    expect(body("fresh_unfinished")).toBe("private text B");
    expect(body("old_done")).toBeNull();
  });
});
