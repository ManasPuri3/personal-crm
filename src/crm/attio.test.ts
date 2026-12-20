import { describe, it, expect } from "vitest";
import { AttioClient, CrmLookupError, CrmCreateUncertainError } from "./attio";

// Synthetic people only (example.test domain).
interface SeedPerson {
  id: string;
  name: string;
  email?: string;
  context?: string;
}
interface StoredNote {
  id: string;
  parentId: string;
  title: string;
  content: string;
}
interface Call {
  method: string;
  path: string;
  body: unknown;
}
type NoteMode = "ok" | "hang-no-apply" | "hang-after-apply" | "http-500" | "http-422";

function fakeAttio(seed: SeedPerson[]) {
  const people = seed.map((p) => ({ ...p }));
  const notes: StoredNote[] = [];
  const calls: Call[] = [];
  const faults = {
    noteMode: "ok" as NoteMode,
    listNotesStatus: 200,
    getRecordFailures: 0, // number of 503s returned for GET person before success
    queryStatus: 200,
  };
  let seq = 0;

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const hang = (signal: AbortSignal | null | undefined) =>
    new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));

  const toRecord = (p: { id: string; name: string; email?: string; context?: string }) => ({
    id: { workspace_id: "ws_synthetic", object_id: "obj_people", record_id: p.id },
    values: {
      name: [{ first_name: p.name.split(" ")[0], last_name: p.name.split(" ").slice(1).join(" "), full_name: p.name }],
      email_addresses: p.email ? [{ email_address: p.email }] : [],
      job_title: p.context ? [{ value: p.context }] : [],
    },
  });

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname + url.search, body });

    const personGet = url.pathname.match(/^\/v2\/objects\/people\/records\/([^/]+)$/);
    if (method === "GET" && personGet) {
      if (faults.getRecordFailures > 0) {
        faults.getRecordFailures--;
        return json(503, { error: "unavailable" });
      }
      const p = people.find((x) => x.id === personGet[1]);
      return p ? json(200, { data: toRecord(p) }) : json(404, { error: "not_found" });
    }

    if (method === "POST" && url.pathname === "/v2/objects/people/records/query") {
      if (faults.queryStatus !== 200) return json(faults.queryStatus, { error: "down" });
      const filter = body.filter as Record<string, unknown>;
      const emailEq = (filter.email_addresses as any)?.email_address?.$eq as string | undefined;
      const nameContains = (filter.name as any)?.full_name?.$contains as string | undefined;
      // Deliberately loose server: substring and case-insensitive. Client must re-check exactness.
      const hits = people.filter((p) => {
        if (emailEq !== undefined) return (p.email ?? "").toLowerCase().includes(emailEq.toLowerCase());
        if (nameContains !== undefined) return p.name.toLowerCase().includes(nameContains.toLowerCase());
        return false;
      });
      return json(200, { data: hits.map(toRecord) });
    }

    if (method === "POST" && url.pathname === "/v2/objects/people/records") {
      const values = body.data.values as Record<string, any>;
      const name = values.name[0].full_name as string;
      const id = `pp_new_${++seq}`;
      people.push({ id, name, email: values.email_addresses?.[0]?.email_address, context: undefined });
      return json(200, { data: toRecord(people[people.length - 1]!) });
    }

    if (method === "GET" && url.pathname === "/v2/notes") {
      if (faults.listNotesStatus !== 200) return json(faults.listNotesStatus, { error: "down" });
      const parent = url.searchParams.get("parent_record_id");
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "10");
      // Documented Attio range is 1-50. Reject anything else so a bad page size fails the tests.
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) return json(400, { error: "limit must be 1-50" });
      const mine = notes.filter((n) => n.parentId === parent);
      const page = mine.slice(offset, offset + limit).map((n) => ({
        id: { note_id: n.id },
        title: n.title,
      }));
      return json(200, { data: page });
    }

    if (method === "POST" && url.pathname === "/v2/notes") {
      const d = body.data as Record<string, string>;
      const store = () => {
        const note = { id: `nt_${++seq}`, parentId: d.parent_record_id!, title: d.title!, content: d.content! };
        notes.push(note);
        return note;
      };
      switch (faults.noteMode) {
        case "ok":
          return json(200, { data: { id: { note_id: store().id } } });
        case "hang-no-apply":
          return hang(init?.signal);
        case "hang-after-apply":
          store();
          return hang(init?.signal);
        case "http-500":
          return json(500, { error: "boom" });
        case "http-422":
          return json(422, { error: "invalid" });
      }
    }

    return json(404, { error: "no route" });
  }) as unknown as typeof fetch;

  const client = new AttioClient({
    token: "synthetic-token",
    fetch: fetchFn,
    timeoutMs: 20,
    sleep: async () => {},
  });
  return { client, calls, notes, people, faults };
}

const seedBasic: SeedPerson[] = [
  { id: "pp_maya", name: "Maya Synthetic", email: "maya@example.test" },
  { id: "pp_maya_decoy", name: "Maya Decoy", email: "x.maya@example.test" },
];

describe("findPerson", () => {
  it("matches on exact email, case-insensitively, rejecting loose server hits", async () => {
    const { client } = fakeAttio(seedBasic);
    const r = await client.findPerson({ email: "MAYA@example.test", name: "Someone Else" });
    expect(r).toEqual({ kind: "match", person: { id: "pp_maya", name: "Maya Synthetic", context: undefined } });
  });

  it("prefers a known Attio ID and does not search", async () => {
    const { client, calls } = fakeAttio(seedBasic);
    const r = await client.findPerson({ attioId: "pp_maya", email: "maya@example.test", name: "Maya Synthetic" });
    expect(r.kind).toBe("match");
    expect(calls.some((c) => c.path.endsWith("/query"))).toBe(false);
  });

  it("falls through to email when the Attio ID is stale", async () => {
    const { client } = fakeAttio(seedBasic);
    const r = await client.findPerson({ attioId: "pp_gone", email: "maya@example.test", name: "Maya Synthetic" });
    expect(r.kind === "match" && r.person.id).toBe("pp_maya");
  });

  it("returns ambiguous when two people share a full name and no context is given", async () => {
    const { client } = fakeAttio([
      { id: "pp_s1", name: "Sam Example", context: "evals startup" },
      { id: "pp_s2", name: "Sam Example", context: "climate group" },
    ]);
    const r = await client.findPerson({ name: "sam   example" });
    expect(r).toEqual({
      kind: "ambiguous",
      candidates: [
        { id: "pp_s1", name: "Sam Example", context: "evals startup" },
        { id: "pp_s2", name: "Sam Example", context: "climate group" },
      ],
    });
  });

  it("uses context to narrow a name match to one person", async () => {
    const { client } = fakeAttio([
      { id: "pp_s1", name: "Sam Example", context: "evals startup" },
      { id: "pp_s2", name: "Sam Example", context: "climate group" },
    ]);
    const r = await client.findPerson({ name: "Sam Example", context: "Evals meetup" });
    expect(r.kind === "match" && r.person.id).toBe("pp_s1");
  });

  it("does not guess when context matches neither candidate", async () => {
    const { client } = fakeAttio([
      { id: "pp_s1", name: "Sam Example", context: "evals startup" },
      { id: "pp_s2", name: "Sam Example", context: "climate group" },
    ]);
    const r = await client.findPerson({ name: "Sam Example", context: "Stanford" });
    expect(r.kind).toBe("ambiguous");
    expect(r.kind === "ambiguous" && r.candidates.length).toBe(2);
  });

  it("returns none when no person has the full normalized name", async () => {
    const { client } = fakeAttio(seedBasic);
    expect(await client.findPerson({ name: "Nobody Synthetic" })).toEqual({ kind: "none" });
    expect(await client.findPerson({ name: "Maya" })).toEqual({ kind: "none" });
  });

  it("matches a single full-name hit with no contradicting context", async () => {
    const { client } = fakeAttio(seedBasic);
    const r = await client.findPerson({ name: "Maya Synthetic" });
    expect(r.kind === "match" && r.person.id).toBe("pp_maya");
  });

  it("throws instead of returning none when the search is unavailable", async () => {
    const { client, faults } = fakeAttio(seedBasic);
    faults.queryStatus = 503;
    await expect(client.findPerson({ name: "Maya Synthetic" })).rejects.toBeInstanceOf(CrmLookupError);
  });

  it("retries a transient 503 on a safe GET and then succeeds", async () => {
    const { client, calls, faults } = fakeAttio(seedBasic);
    faults.getRecordFailures = 1;
    const r = await client.findPerson({ attioId: "pp_maya", name: "x" });
    expect(r.kind).toBe("match");
    expect(calls.filter((c) => c.path === "/v2/objects/people/records/pp_maya")).toHaveLength(2);
  });
});

describe("createPerson", () => {
  it("creates with name and email only and returns the candidate", async () => {
    const { client, calls } = fakeAttio([]);
    const c = await client.createPerson({ name: "Ada Synthetic", email: "ada@example.test" });
    expect(c.name).toBe("Ada Synthetic");
    const post = calls.find((x) => x.path === "/v2/objects/people/records")!;
    expect(Object.keys((post.body as any).data.values).sort()).toEqual(["email_addresses", "name"]);
  });

  it("reports uncertain on timeout and is not retried", async () => {
    let posts = 0;
    const slow = new AttioClient({
      token: "synthetic-token",
      fetch: ((_: unknown, init?: RequestInit) => {
        posts++;
        return new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
      }) as unknown as typeof fetch,
      timeoutMs: 20,
      sleep: async () => {},
    });
    await expect(slow.createPerson({ name: "Ada Synthetic" })).rejects.toBeInstanceOf(CrmCreateUncertainError);
    expect(posts).toBe(1);
  });
});

describe("appendNote", () => {
  const note = { actionId: "act_synth_001", dateIso: "2027-01-05T18:00:00Z", text: "Met at the synthetic meetup." };

  it("writes one native note with the actionId in the title and dated text", async () => {
    const { client, notes } = fakeAttio(seedBasic);
    const r = await client.appendNote("pp_maya", note);
    expect(r.status).toBe("succeeded");
    expect(r.providerId).toBeDefined();
    expect(notes).toHaveLength(1);
    expect(notes[0]!.title).toContain("[act_synth_001]");
    expect(notes[0]!.content.startsWith("2027-01-05T18:00:00Z\n")).toBe(true);
  });

  it("reconciles a note that applied despite a timeout, without a second POST", async () => {
    const { client, notes, calls, faults } = fakeAttio(seedBasic);
    faults.noteMode = "hang-after-apply";
    const first = await client.appendNote("pp_maya", note);
    expect(first.status).toBe("uncertain");

    faults.noteMode = "ok";
    const second = await client.appendNote("pp_maya", note);
    expect(second.status).toBe("succeeded");
    expect(second.detail).toContain("reconciled");
    expect(notes).toHaveLength(1);
    expect(calls.filter((c) => c.method === "POST" && c.path === "/v2/notes")).toHaveLength(1);
  });

  it("is uncertain on timeout and does not resend within the same call", async () => {
    const { client, notes, calls, faults } = fakeAttio(seedBasic);
    faults.noteMode = "hang-no-apply";
    const r = await client.appendNote("pp_maya", note);
    expect(r.status).toBe("uncertain");
    expect(notes).toHaveLength(0);
    expect(calls.filter((c) => c.method === "POST" && c.path === "/v2/notes")).toHaveLength(1);
  });

  it("re-sends only after reconcile confirms the earlier note never applied", async () => {
    const { client, notes, faults } = fakeAttio(seedBasic);
    faults.noteMode = "hang-no-apply";
    expect((await client.appendNote("pp_maya", note)).status).toBe("uncertain");
    faults.noteMode = "ok";
    expect((await client.appendNote("pp_maya", note)).status).toBe("succeeded");
    expect(notes).toHaveLength(1);
  });

  it("treats a 500 on the note POST as uncertain, not failed", async () => {
    const { client, faults, calls } = fakeAttio(seedBasic);
    faults.noteMode = "http-500";
    expect((await client.appendNote("pp_maya", note)).status).toBe("uncertain");
    expect(calls.filter((c) => c.method === "POST" && c.path === "/v2/notes")).toHaveLength(1);
  });

  it("treats a 422 on the note POST as a definitive failure", async () => {
    const { client, faults } = fakeAttio(seedBasic);
    faults.noteMode = "http-422";
    expect((await client.appendNote("pp_maya", note)).status).toBe("failed");
  });

  it("sends nothing when the existing-note check cannot complete", async () => {
    const { client, notes, calls, faults } = fakeAttio(seedBasic);
    faults.listNotesStatus = 503;
    const r = await client.appendNote("pp_maya", note);
    expect(r.status).toBe("uncertain");
    expect(notes).toHaveLength(0);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("never modifies existing person records", async () => {
    const { client, calls } = fakeAttio(seedBasic);
    await client.findPerson({ email: "maya@example.test", name: "Maya Synthetic" });
    await client.appendNote("pp_maya", note);
    await client.createPerson({ name: "Ada Synthetic" });
    expect(calls.map((c) => c.method).every((m) => m === "GET" || m === "POST")).toBe(true);
    expect(calls.some((c) => c.path.startsWith("/v2/objects/people/records/pp_maya") && c.method !== "GET")).toBe(false);
  });
});
