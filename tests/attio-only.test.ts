import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DatabaseSync as Db, SQLInputValue } from "node:sqlite";
import { handleInbound } from "../src/app";
import type { AppD1Like } from "../src/app/d1-store";
import { buildDeps } from "../src/app/wire";
import type { SendblueMessenger } from "../src/messaging/sendblue-reply";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => Db };
const OWNER = "+12025550101";

function db(): AppD1Like {
  const raw = new DatabaseSync(":memory:");
  for (const f of ["migrations/0001_init.sql", "migrations/0002_events_end.sql"]) raw.exec(readFileSync(f, "utf8"));
  return {
    prepare: (sql: string) => ({
      bind: (...v: unknown[]) => {
        const p = v as SQLInputValue[];
        return {
          run: async () => ({ meta: { changes: Number(raw.prepare(sql).run(...p).changes) } }),
          first: async <T>() => (raw.prepare(sql).get(...p) as T | undefined) ?? null,
          all: async <T>() => ({ results: raw.prepare(sql).all(...p) as T[] }),
        };
      },
    }),
  };
}

/** Fake Attio. Records every URL so the test can prove nothing else was contacted. */
function fakeAttio() {
  const urls: string[] = [];
  const people: { id: string; name: string }[] = [];
  const notes: { id: string; title: string; content: string; parent: string }[] = [];
  const j = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    urls.push(`${url.host}${url.pathname}`);
    if (url.host !== "api.attio.com") return j({ error: "unexpected host" }, 599);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (method === "POST" && url.pathname === "/v2/objects/people/records/query") {
      return j({ data: people.map((p) => ({ id: { record_id: p.id }, values: { name: [{ full_name: p.name }] } })) });
    }
    if (method === "POST" && url.pathname === "/v2/objects/people/records") {
      const full = body.data.values.name[0].full_name as string;
      const rec = { id: `rec-${people.length + 1}`, name: full };
      people.push(rec);
      return j({ data: { id: { record_id: rec.id }, values: { name: [{ full_name: full }] } } });
    }
    if (method === "GET" && url.pathname === "/v2/notes") {
      const limit = Number(url.searchParams.get("limit"));
      if (limit < 1 || limit > 50) return j({ error: "bad limit" }, 400);
      const parent = url.searchParams.get("parent_record_id");
      return j({ data: notes.filter((n) => n.parent === parent).map((n) => ({ id: { note_id: n.id }, title: n.title })) });
    }
    if (method === "POST" && url.pathname === "/v2/notes") {
      const d = body.data;
      const n = { id: `note-${notes.length + 1}`, title: d.title, content: d.content, parent: d.parent_record_id };
      notes.push(n);
      return j({ data: { id: { note_id: n.id } } });
    }
    return j({ error: "unhandled" }, 404);
  }) as unknown as typeof fetch;
  return { urls, people, notes, fetchFn };
}

function setup() {
  const sent: string[] = [];
  const messenger = {
    send: async (_to: string, text: string, key: string) => {
      sent.push(text);
      return { actionId: key, kind: "reply", status: "succeeded" as const, detail: "sent" };
    },
  } as unknown as SendblueMessenger;
  const attio = fakeAttio();
  const built = buildDeps({ DB: db(), ATTIO_TOKEN: "synthetic-token" }, { ownerPhone: OWNER, messenger, fetchFn: attio.fetchFn });
  if (!built.ok) throw new Error("expected deps");
  let n = 0;
  const msg = (text: string) => ({ providerMessageId: `m${++n}`, sender: OWNER, receivedAtIso: "2027-01-05T10:00:00-08:00", text });
  return { deps: built.deps, sent, attio, msg };
}

describe("Attio configured alone (Airtable, Calendar, OpenAI not configured)", () => {
  it("a typed note creates the person and one note, contacting only Attio", async () => {
    const { deps, sent, attio, msg } = setup();
    await handleInbound(deps, msg("note Zara Quillfeather | Fictional test contact for the Attio setup check"));
    expect(attio.people).toEqual([{ id: "rec-1", name: "Zara Quillfeather" }]);
    expect(attio.notes).toHaveLength(1);
    expect(attio.notes[0]?.content).toContain("Fictional test contact");
    expect(sent.join("\n")).toMatch(/Saved Zara Quillfeather in Attio/);
    expect(new Set(attio.urls.map((u) => u.split("/")[0]))).toEqual(new Set(["api.attio.com"]));
  });

  it("a follow-up reports that Airtable is not configured and never claims it was added", async () => {
    const { deps, sent, attio, msg } = setup();
    await handleInbound(deps, msg("note Zara Quillfeather | Test | follow-up=Send repo | due=2027-01-08"));
    const reply = sent.join("\n");
    expect(reply).toMatch(/Saved Zara Quillfeather in Attio/);
    expect(reply).toMatch(/Airtable follow-up .* failed .*not configured/i);
    expect(reply).not.toMatch(/Added 'Send repo'/);
    expect(new Set(attio.urls.map((u) => u.split("/")[0]))).toEqual(new Set(["api.attio.com"]));
  });

  it("a calendar request previews, and yes reports Google Calendar is not configured", async () => {
    const { deps, sent, msg } = setup();
    await handleInbound(deps, msg("event Dinner test | 2027-01-07 | 19:00 | 90m | Nowhere"));
    await handleInbound(deps, msg("yes"));
    expect(sent.at(-1)).toMatch(/Google Calendar is not configured/);
    expect(sent.at(-1)).not.toMatch(/^Added/m);
  });

  it("free text never reaches a model: AI is off by default", async () => {
    const { deps, sent, attio, msg } = setup();
    await handleInbound(deps, msg("Met someone nice today"));
    expect(sent.join("\n")).toMatch(/AI parsing is unavailable/);
    expect(attio.urls).toHaveLength(0);
  });
});
