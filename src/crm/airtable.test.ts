import { describe, it, expect } from "vitest";
import {
  AirtableClient,
  createMonthlyCallCounter,
  DEFAULT_AIRTABLE_MONTHLY_CAP,
  FOLLOWUP_FIELDS,
} from "./airtable";

type Row = { id: string; fields: Record<string, unknown> };

/** Fake Airtable performUpsert: merges on fieldsToMergeOn, updates only the fields sent. */
function fakeAirtable(opts: { failStatuses?: number[]; hangAfterApply?: number } = {}) {
  const rows: Row[] = [];
  const paths: string[] = [];
  let seq = 0;
  const failQueue = [...(opts.failStatuses ?? [])];
  let hangsLeft = opts.hangAfterApply ?? 0;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    paths.push(String(input));
    const body = JSON.parse(String(init?.body ?? "{}"));
    const recMatch = /\/(rec_synth_\d+)$/.exec(String(input));
    if (recMatch) {
      // Record-level PATCH (used once to set the initial Status on a new record).
      const row = rows.find((x) => x.id === recMatch[1]);
      if (!row) return json(404, { error: { type: "NOT_FOUND" } });
      Object.assign(row.fields, body.fields);
      return json(200, row);
    }
    const key: string = body.performUpsert.fieldsToMergeOn[0];

    const failStatus = failQueue.shift();
    if (failStatus !== undefined) return json(failStatus, { error: { type: "TRANSIENT" } });

    const createdRecords: string[] = [];
    const updatedRecords: string[] = [];
    const records: Row[] = [];
    for (const r of body.records as Array<{ fields: Record<string, unknown> }>) {
      const existing = rows.find((x) => x.fields[key] === r.fields[key]);
      if (existing) {
        Object.assign(existing.fields, r.fields);
        updatedRecords.push(existing.id);
        records.push(existing);
      } else {
        const row = { id: `rec_synth_${++seq}`, fields: { ...r.fields } };
        rows.push(row);
        createdRecords.push(row.id);
        records.push(row);
      }
    }
    const response = json(200, { records, createdRecords, updatedRecords });
    if (hangsLeft > 0) {
      // Applied on the server, but the response is lost: the caller sees a timeout.
      hangsLeft--;
      return new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
    }
    return response;
  }) as unknown as typeof fetch;

  return { rows, paths, fetchFn };
}

const base = {
  token: "synthetic-token",
  baseId: "appSynthetic01",
  fetch: undefined as unknown as typeof fetch,
  timeoutMs: 50,
  sleep: async () => {},
};

describe("upsertFollowUp", () => {
  it("creates one follow-up keyed on the action key with all fields", async () => {
    const f = fakeAirtable();
    const client = new AirtableClient({ ...base, fetch: f.fetchFn });
    const r = await client.upsertFollowUp({
      actionKey: "act_synth_100",
      attioId: "pp_maya",
      task: "Send Maya the repo",
      dueDate: "2027-01-08",
    });
    expect(r.status).toBe("succeeded");
    expect(r.providerId).toBe("rec_synth_1");
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0]!.fields).toMatchObject({
      [FOLLOWUP_FIELDS.actionKey]: "act_synth_100",
      [FOLLOWUP_FIELDS.attioContact]: "pp_maya",
      [FOLLOWUP_FIELDS.task]: "Send Maya the repo",
      [FOLLOWUP_FIELDS.dueDate]: "2027-01-08",
      [FOLLOWUP_FIELDS.status]: "Open",
    });
    expect(String(f.rows[0]!.fields[FOLLOWUP_FIELDS.updatedAt])).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(f.paths[0]).toContain("/appSynthetic01/Follow-ups");
  });

  it("a deadline change never resets Status, so a completed task stays completed", async () => {
    const f = fakeAirtable();
    const client = new AirtableClient({ ...base, fetch: f.fetchFn });
    await client.upsertFollowUp({ actionKey: "act_synth_300", attioId: "pp_maya", task: "Repo", dueDate: "2027-01-08" });
    f.rows[0]!.fields[FOLLOWUP_FIELDS.status] = "Done"; // owner completes it in Airtable
    await client.upsertFollowUp({ actionKey: "act_synth_300", attioId: "pp_maya", task: "Repo", dueDate: "2027-01-15" });
    expect(f.rows[0]!.fields[FOLLOWUP_FIELDS.status]).toBe("Done");
    expect(f.rows[0]!.fields[FOLLOWUP_FIELDS.dueDate]).toBe("2027-01-15");
  });

  it("a changed deadline updates the same record", async () => {
    const f = fakeAirtable();
    const client = new AirtableClient({ ...base, fetch: f.fetchFn });
    const first = await client.upsertFollowUp({ actionKey: "act_synth_200", attioId: "pp_maya", task: "Repo", dueDate: "2027-01-08" });
    const second = await client.upsertFollowUp({ actionKey: "act_synth_200", attioId: "pp_maya", task: "Repo", dueDate: "2027-01-15" });
    expect(second.providerId).toBe(first.providerId);
    expect(second.detail).toContain("updated in place");
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0]!.fields[FOLLOWUP_FIELDS.dueDate]).toBe("2027-01-15");
  });

  it("retries a throttled upsert and counts every attempt against the cap", async () => {
    const f = fakeAirtable({ failStatuses: [429] });
    const counter = createMonthlyCallCounter({ cap: 800 });
    const client = new AirtableClient({ ...base, fetch: f.fetchFn, callCounter: counter });
    const r = await client.upsertFollowUp({ actionKey: "act_synth_300", attioId: "pp_maya", task: "Call", dueDate: "2027-02-01" });
    expect(r.status).toBe("succeeded");
    expect(f.rows).toHaveLength(1);
    expect(counter.used()).toBe(3); // 429, upsert, then one call to set the initial Status
  });

  it("re-running after exhausted timeouts converges on one record", async () => {
    // Every attempt applies server-side then loses the response, so the first call exhausts retries.
    const f = fakeAirtable({ hangAfterApply: 3 });
    const client = new AirtableClient({ ...base, fetch: f.fetchFn, retry: { maxAttempts: 3 } });
    const input = { actionKey: "act_synth_400", attioId: "pp_maya", task: "Repo", dueDate: "2027-03-01" };
    expect((await client.upsertFollowUp(input)).status).toBe("uncertain");
    const again = await client.upsertFollowUp({ ...input, dueDate: "2027-03-05" });
    expect(again.status).toBe("succeeded");
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0]!.fields[FOLLOWUP_FIELDS.dueDate]).toBe("2027-03-05");
  });

  it("refuses at the injected cap without sending", async () => {
    const f = fakeAirtable();
    const counter = createMonthlyCallCounter({ cap: 4 }); // a new record costs two calls: upsert + initial Status
    const client = new AirtableClient({ ...base, fetch: f.fetchFn, callCounter: counter });
    const input = { attioId: "pp_maya", task: "Call", dueDate: "2027-04-01" };
    expect((await client.upsertFollowUp({ ...input, actionKey: "act_synth_501" })).status).toBe("succeeded");
    expect((await client.upsertFollowUp({ ...input, actionKey: "act_synth_502" })).status).toBe("succeeded");
    const refused = await client.upsertFollowUp({ ...input, actionKey: "act_synth_503" });
    expect(refused.status).toBe("failed");
    expect(refused.detail).toContain("cap");
    expect(f.paths).toHaveLength(4);
    expect(f.rows).toHaveLength(2);
  });

  it("defaults to an 800 per month cap", async () => {
    expect(DEFAULT_AIRTABLE_MONTHLY_CAP).toBe(800);
    const f = fakeAirtable();
    const client = new AirtableClient({ ...base, fetch: f.fetchFn });
    const input = { attioId: "pp_maya", task: "Call", dueDate: "2027-05-01" };
    for (let i = 0; i < 400; i++) { // 400 new records x 2 calls = the 800 cap
      const r = await client.upsertFollowUp({ ...input, actionKey: `act_synth_${1000 + i}` });
      expect(r.status).toBe("succeeded");
    }
    const refused = await client.upsertFollowUp({ ...input, actionKey: "act_synth_9999" });
    expect(refused.status).toBe("failed");
    expect(f.paths).toHaveLength(800);
  });

  it("is uncertain when the cap is hit between retry attempts after a send", async () => {
    const f = fakeAirtable({ failStatuses: [503] });
    const counter = createMonthlyCallCounter({ cap: 1 });
    const client = new AirtableClient({ ...base, fetch: f.fetchFn, callCounter: counter });
    const r = await client.upsertFollowUp({ actionKey: "act_synth_600", attioId: "pp_maya", task: "Call" });
    expect(r.status).toBe("uncertain");
    expect(f.paths).toHaveLength(1);
  });

  it("rejects an impossible due date without any call", async () => {
    const f = fakeAirtable();
    const client = new AirtableClient({ ...base, fetch: f.fetchFn });
    const r = await client.upsertFollowUp({ actionKey: "act_synth_700", attioId: "pp_maya", task: "Call", dueDate: "2027-02-30" });
    expect(r.status).toBe("failed");
    expect(f.paths).toHaveLength(0);
  });

  it("treats a 4xx from Airtable as a definitive failure", async () => {
    const f = fakeAirtable({ failStatuses: [422] });
    const client = new AirtableClient({ ...base, fetch: f.fetchFn });
    const r = await client.upsertFollowUp({ actionKey: "act_synth_800", attioId: "pp_maya", task: "Call" });
    expect(r.status).toBe("failed");
    expect(f.paths).toHaveLength(1);
  });
});
