import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { D1Like, D1LikeStatement } from "../budget";
import type { InboundMessage } from "../../contracts";
import { ExtractConfig } from "../config";

const MIGRATION = resolve(dirname(fileURLToPath(import.meta.url)), "../../../migrations/0001_init.sql");

// node:sqlite (Node 22.13+) is loaded via require because Vite 5 does not recognize it as a builtin.
const { DatabaseSync: Sqlite } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => DatabaseSync;
};

/** In-memory SQLite loaded with the real D1 migration. Test-only; no network. */
export function openDb(): DatabaseSync {
  const db = new Sqlite(":memory:");
  db.exec(readFileSync(MIGRATION, "utf8"));
  return db;
}

/** Adapts node:sqlite to the D1-like statement shape used by the budget. */
export function fakeD1(db: DatabaseSync): D1Like {
  return {
    prepare(sql: string): D1LikeStatement {
      const stmt = db.prepare(sql);
      return {
        bind(...values: unknown[]) {
          return {
            async run() {
              const r = stmt.run(...(values as Array<string | number | null>));
              return { meta: { changes: Number(r.changes) } };
            },
          };
        },
      };
    },
  };
}

export function usedOf(db: DatabaseSync, scope: string, period: string): number {
  const row = db.prepare("SELECT used FROM budget WHERE scope = ? AND period = ?").get(scope, period) as
    | { used: number }
    | undefined;
  return row?.used ?? 0;
}

export interface FakeFetchCall { url: string; init: RequestInit }

/** Injected fetch. Records calls; the handler decides the response. */
export function fakeFetch(handler: (call: FakeFetchCall) => Promise<Response> | Response) {
  const calls: FakeFetchCall[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return handler(call);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

/**
 * Successful Responses payload with the given output text. Pass `usage: null` to omit the
 * usage block entirely (unknown usage).
 */
export function okResponse(outputText: string, usage: Record<string, number> | null = { input_tokens: 100, output_tokens: 20, total_tokens: 120 }): Response {
  const body: Record<string, unknown> = {
    id: "resp_synthetic",
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: outputText }] }],
  };
  if (usage !== null) body.usage = usage;
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

export function msg(text: string, receivedAtIso = "2027-01-05T10:00:00-08:00"): InboundMessage {
  return { providerMessageId: `synthetic-${Math.random().toString(36).slice(2)}`, sender: "+15550000001", receivedAtIso, text };
}

/** Config with AI on and a non-zero lifetime allowance. Values are synthetic. */
export function cfg(overrides: Record<string, unknown> = {}): ExtractConfig {
  return ExtractConfig.parse({ aiEnabled: true, modelTokensLifetime: 1_000_000, ...overrides });
}

export const FAKE_KEY = "sk-synthetic-test-key-0000";
