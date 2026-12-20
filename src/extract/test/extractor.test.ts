import { describe, it, expect, beforeEach } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { ModelExtractor, type ExtractResult } from "../extractor";
import { D1Budget, d1Storage, budgetLimitsFrom, type BudgetLimits } from "../budget";
import { FALLBACK } from "../fallback";
import { estimateInputTokens } from "../model-io";
import { Config, type Budget } from "../../contracts";
import { openDb, fakeD1, fakeFetch, okResponse, msg, cfg, usedOf, FAKE_KEY, type FakeFetchCall } from "./helpers";
import { ExtractConfig } from "../config";

const NOW = "2027-01-05T10:00:00-08:00"; // Tuesday in America/Los_Angeles

interface Harness {
  db: DatabaseSync;
  budget: Budget;
  reserves: number[];
  records: Array<number | null>;
}

function harness(db: DatabaseSync, limits: Partial<BudgetLimits> = {}): Harness {
  const full: BudgetLimits = { dailyCalls: 10, monthlyTokens: 20000, lifetimeTokens: 1_000_000, ...limits };
  const inner = new D1Budget(d1Storage(fakeD1(db)), full, "America/Los_Angeles", () => new Date(NOW));
  const reserves: number[] = [];
  const records: Array<number | null> = [];
  const budget: Budget = {
    reserve: async (t) => { reserves.push(t); return inner.reserve(t); },
    record: async (a) => { records.push(a); return inner.record(a); },
  };
  return { db, budget, reserves, records };
}

/** Model output with every schema key present, overridden per test. */
function out(partial: Record<string, unknown>): string {
  const base: Record<string, unknown> = {
    type: "clarify", personName: null, email: null, context: null, noteText: null,
    followUpTask: null, followUpDueText: null, title: null, dateText: null, timeText: null,
    durationMinutes: null, location: null, kind: null, eventHint: null, question: null,
  };
  return JSON.stringify({ ...base, ...partial });
}

function build(h: Harness, c: ExtractConfig, fetchFn: typeof fetch, extra: { timeoutMs?: number; apiKey?: string | undefined } = {}) {
  return new ModelExtractor({
    config: c,
    apiKey: "apiKey" in extra ? extra.apiKey : FAKE_KEY,
    fetch: fetchFn,
    budget: h.budget,
    timeoutMs: extra.timeoutMs,
  });
}

const LOCAL_INPUTS = [
  "ping",
  "yes",
  "cancel",
  "3",
  "event Dinner with Maya | 2027-01-07 | 19:00 | 90m | Tamarine",
  "note Maya Chen | Met at the AI meetup | follow-up=Send repo | due=2027-01-08",
  "event Dinner | 2027-02-30 | 19:00",
  "note Maya Chen |",
];

describe("zero model calls", () => {
  let db: DatabaseSync;
  beforeEach(() => { db = openDb(); });

  it.each(LOCAL_INPUTS)("local input %j makes no fetch and no budget calls", async (text) => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({})));
    const ex = build(h, cfg(), f.fn);
    const res = await ex.extractDetailed(msg(text));
    expect(res.path).toBe("local");
    expect(res.modelCalls).toBe(0);
    expect(f.calls).toHaveLength(0);
    expect(h.reserves).toHaveLength(0);
    expect(h.records).toHaveLength(0);
  });

  it("returns the typed intent for the PRD event example", async () => {
    const h = harness(db);
    const ex = build(h, cfg(), fakeFetch(() => okResponse(out({}))).fn);
    const r = await ex.extract(msg("event Dinner with Maya | 2027-01-07 | 19:00 | 90m | Tamarine"));
    expect(r).toMatchObject({ type: "typed", intent: { type: "event", date: "2027-01-07", durationMinutes: 90 } });
  });

  it("makes no call for empty or over-long input", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({})));
    const ex = build(h, cfg(), f.fn);
    const empty = await ex.extractDetailed(msg("   "));
    const long = await ex.extractDetailed(msg("x".repeat(1501)));
    expect(empty.path).toBe("empty");
    expect(long.path).toBe("too_long");
    expect(long.result).toEqual({ type: "clarify", question: FALLBACK.tooLong });
    expect(f.calls).toHaveLength(0);
    expect(h.reserves).toHaveLength(0);
  });
});

describe("free text: at most one model call", () => {
  let db: DatabaseSync;
  beforeEach(() => { db = openDb(); });

  it("makes exactly one request for a valid note and maps it to an Intent", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({
      type: "note", personName: "Maya Chen", context: "Stanford AI meetup", noteText: "Met at the AI meetup. She works on evals.",
      followUpTask: "Send her my repo", followUpDueText: "Friday",
    })));
    const res = await build(h, cfg(), f.fn).extractDetailed(msg("Met Maya Chen at the Stanford AI meetup. She works on evals. Send her my repo Friday."));
    expect(f.calls).toHaveLength(1);
    expect(res.modelCalls).toBe(1);
    expect(res.path).toBe("model");
    expect(res.result).toEqual({
      type: "note",
      personName: "Maya Chen",
      context: "Stanford AI meetup",
      noteText: "Met at the AI meetup. She works on evals.",
      followUp: { task: "Send her my repo", dueDate: "2027-01-08" },
    });
  });

  it("does not retry after invalid output", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse("definitely not json"));
    const res = await build(h, cfg(), f.fn).extractDetailed(msg("Call with Jordan Friday."));
    expect(f.calls).toHaveLength(1);
    expect(res.modelCalls).toBe(1);
  });

  it("does not retry after a network failure", async () => {
    const h = harness(db);
    const f = fakeFetch(() => { throw new TypeError("synthetic network failure"); });
    const res = await build(h, cfg(), f.fn).extractDetailed(msg("Call with Jordan Friday."));
    expect(f.calls).toHaveLength(1);
    expect(res.path).toBe("unavailable");
  });

  it("uses the configured model name verbatim, with no substitution", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "clarify", question: "What time?" })));
    await build(h, cfg({ openaiModel: "gpt-synthetic-test-model" }), f.fn).extract(msg("Call with Jordan Friday."));
    const body = JSON.parse(String(f.calls[0]!.init.body));
    expect(body.model).toBe("gpt-synthetic-test-model");
  });

  it("defaults the model to gpt-6-luna", () => {
    expect(ExtractConfig.parse({}).openaiModel).toBe("gpt-6-luna");
    expect(Config.parse({})).toBeDefined();
  });
});

describe("request shape", () => {
  let db: DatabaseSync;
  beforeEach(() => { db = openDb(); });

  it("sends reasoning none, a strict JSON schema, max 200 output tokens, and no stored state", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "clarify", question: "What time?" })));
    await build(h, cfg(), f.fn).extract(msg("Call with Jordan Friday."));
    const call = f.calls[0]!;
    expect(call.url).toBe("https://api.openai.com/v1/responses");
    expect(call.init.method).toBe("POST");
    const body = JSON.parse(String(call.init.body));
    expect(body.reasoning).toEqual({ effort: "none" });
    expect(body.max_output_tokens).toBe(200);
    expect(body.store).toBe(false);
    expect(body.text.format).toMatchObject({ type: "json_schema", strict: true });
    expect(body.text.format.schema.additionalProperties).toBe(false);
    expect(body.text.format.schema.required).toEqual(Object.keys(body.text.format.schema.properties));
  });

  it("sends the API key only in the Authorization header, never in the body", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "clarify", question: "What time?" })));
    await build(h, cfg(), f.fn).extract(msg("Call with Jordan Friday."));
    const call = f.calls[0]!;
    expect((call.init.headers as Record<string, string>).authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(String(call.init.body)).not.toContain(FAKE_KEY);
  });

  it("sends only the message and sanitized pending fields, never sender or CRM identifiers", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "clarify", question: "What time?" })));
    const pending = {
      kind: "need_field", draftType: "event", missing: ["time"], title: "Dinner with Maya", date: "2027-01-08",
      attioId: "rec_SECRETID_123", eventId: "evt_SECRETID_456", rawText: "SECRET RAW BODY", email: "hidden@example.com",
    };
    await build(h, cfg(), f.fn).extract(msg("7 pm please"), pending);
    const sent = String(f.calls[0]!.init.body);
    expect(sent).toContain("7 pm please");
    expect(sent).toContain("Dinner with Maya");
    expect(sent).toContain("time");
    expect(sent).not.toContain("rec_SECRETID");
    expect(sent).not.toContain("evt_SECRETID");
    expect(sent).not.toContain("SECRET RAW BODY");
    expect(sent).not.toContain("hidden@example.com");
    expect(sent).not.toContain("+15550000001");
  });

  it("ignores a malformed pending hint without failing", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "clarify", question: "What time?" })));
    const res = await build(h, cfg(), f.fn).extractDetailed(msg("7 pm"), { kind: "bogus" });
    expect(res.path).toBe("model");
    expect(String(f.calls[0]!.init.body)).not.toContain("bogus");
  });

  it("uses the configured base URL", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "clarify", question: "?" })));
    await build(h, cfg({ openaiBaseUrl: "https://proxy.example.test/v1/" }), f.fn).extract(msg("hello there"));
    expect(f.calls[0]!.url).toBe("https://proxy.example.test/v1/responses");
  });
});

describe("gates: disabled AI and caps return the typed-command fallback with zero requests", () => {
  let db: DatabaseSync;
  beforeEach(() => { db = openDb(); });

  it("AI disabled: no fetch and no budget reserve", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({})));
    const res = await build(h, cfg({ aiEnabled: false }), f.fn).extractDetailed(msg("Call with Jordan Friday."));
    expect(res.path).toBe("unavailable");
    expect(res.result).toEqual({ type: "clarify", question: FALLBACK.unavailable });
    expect(f.calls).toHaveLength(0);
    expect(h.reserves).toHaveLength(0);
  });

  it("no API key: treated as disabled", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({})));
    const res = await build(h, cfg(), f.fn, { apiKey: undefined }).extractDetailed(msg("Call with Jordan Friday."));
    expect(res.path).toBe("unavailable");
    expect(f.calls).toHaveLength(0);
  });

  it("lifetime allowance of 0 (the default): no fetch", async () => {
    const h = harness(db, { lifetimeTokens: 0 });
    const f = fakeFetch(() => okResponse(out({})));
    const c = ExtractConfig.parse({ aiEnabled: true });
    const res = await build(h, c, f.fn).extractDetailed(msg("Call with Jordan Friday."));
    expect(res.path).toBe("unavailable");
    expect(f.calls).toHaveLength(0);
  });

  it("daily call cap: the request after the cap makes no fetch", async () => {
    const h = harness(db, { dailyCalls: 2 });
    const f = fakeFetch(() => okResponse(out({ type: "clarify", question: "?" })));
    const ex = build(h, cfg(), f.fn);
    const results: ExtractResult[] = [];
    for (let i = 0; i < 3; i++) results.push(await ex.extractDetailed(msg(`Call with Jordan ${i}`)));
    expect(f.calls).toHaveLength(2);
    expect(results[2]!.path).toBe("unavailable");
    expect(results[2]!.result).toEqual({ type: "clarify", question: FALLBACK.unavailable });
    expect(results[2]!.modelCalls).toBe(0);
    expect(FALLBACK.unavailable).toContain("ping");
    expect(FALLBACK.unavailable).toContain("event Title");
    expect(FALLBACK.unavailable).toContain("note Name");
  });

  it("monthly token cap: a preflight that does not fit makes no fetch", async () => {
    const h = harness(db, { monthlyTokens: 50 });
    const f = fakeFetch(() => okResponse(out({})));
    const res = await build(h, cfg(), f.fn).extractDetailed(msg("Call with Jordan Friday."));
    expect(res.path).toBe("unavailable");
    expect(f.calls).toHaveLength(0);
  });

  it("monthly token cap exhausted by earlier calls: later free text gets the fallback", async () => {
    const h = harness(db, { monthlyTokens: 1000 });
    const f = fakeFetch(() => okResponse(out({ type: "clarify", question: "?" }), { input_tokens: 500, output_tokens: 300, total_tokens: 800 }));
    const ex = build(h, cfg(), f.fn);
    expect((await ex.extractDetailed(msg("Call with Jordan Friday."))).path).toBe("model");
    const second = await ex.extractDetailed(msg("Call with Jordan Friday again."));
    expect(second.path).toBe("unavailable");
    expect(f.calls).toHaveLength(1);
  });
});

describe("usage accounting", () => {
  let db: DatabaseSync;
  beforeEach(() => { db = openDb(); });

  function expectedReservation(callBody: string): number {
    return estimateInputTokens(JSON.parse(callBody)) + 200;
  }

  it("records known usage and refunds the difference from the reservation", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "clarify", question: "?" }), { input_tokens: 400, output_tokens: 30, total_tokens: 430 }));
    await build(h, cfg(), f.fn).extract(msg("Call with Jordan Friday."));
    expect(h.records).toEqual([430]);
    expect(usedOf(db, "model_tokens", "month:2027-01")).toBe(430);
    expect(usedOf(db, "model_calls", "day:2027-01-05")).toBe(1);
  });

  it("keeps the full reservation when the response has no usage block", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "clarify", question: "?" }), null));
    await build(h, cfg(), f.fn).extract(msg("Call with Jordan Friday."));
    expect(h.records).toEqual([null]);
    expect(usedOf(db, "model_tokens", "month:2027-01")).toBe(expectedReservation(String(f.calls[0]!.init.body)));
  });

  it("keeps the reservation when the network call throws", async () => {
    const h = harness(db);
    const f = fakeFetch(() => { throw new TypeError("synthetic"); });
    const res = await build(h, cfg(), f.fn).extractDetailed(msg("Call with Jordan Friday."));
    expect(res.path).toBe("unavailable");
    expect(h.records).toEqual([null]);
    expect(usedOf(db, "model_tokens", "month:2027-01")).toBe(expectedReservation(String(f.calls[0]!.init.body)));
  });

  it("keeps the reservation on a non-2xx response", async () => {
    const h = harness(db);
    const f = fakeFetch(() => new Response("{}", { status: 500 }));
    await build(h, cfg(), f.fn).extract(msg("Call with Jordan Friday."));
    expect(h.records).toEqual([null]);
    expect(usedOf(db, "model_tokens", "month:2027-01")).toBe(expectedReservation(String(f.calls[0]!.init.body)));
  });

  it("keeps the reservation when the request times out", async () => {
    const h = harness(db);
    const f = fakeFetch(({ init }: FakeFetchCall) => new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    const res = await build(h, cfg(), f.fn, { timeoutMs: 10 }).extractDetailed(msg("Call with Jordan Friday."));
    expect(res.path).toBe("unavailable");
    expect(h.records).toEqual([null]);
    expect(usedOf(db, "model_tokens", "month:2027-01")).toBe(expectedReservation(String(f.calls[0]!.init.body)));
  });

  it("records known usage even when the output is rejected", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse("not json", { input_tokens: 10, output_tokens: 5, total_tokens: 15 }));
    const res = await build(h, cfg(), f.fn).extractDetailed(msg("Call with Jordan Friday."));
    expect(res.path).toBe("rejected");
    expect(h.records).toEqual([15]);
    expect(usedOf(db, "model_tokens", "month:2027-01")).toBe(15);
  });
});

describe("invalid model output is rejected", () => {
  let db: DatabaseSync;
  beforeEach(() => { db = openDb(); });

  const bad: Array<[string, string]> = [
    ["non-JSON prose", "Sure! Here is your note."],
    ["extra key", out({ type: "clarify", question: "?", extra: "nope" })],
    ["unknown type", out({ type: "delete_contact", question: "?" })],
    ["note without person", out({ type: "note", noteText: "Met", personName: null })],
    ["note without text", out({ type: "note", personName: "Maya Chen", noteText: null })],
    ["invalid email", out({ type: "note", personName: "Maya Chen", noteText: "Met", email: "not-an-email" })],
    ["event without title", out({ type: "event", title: null, dateText: "Friday" })],
    ["clarify without question", out({ type: "clarify", question: null })],
    ["JSON array", "[1,2,3]"],
    ["bad kind", out({ type: "event", title: "Dinner", kind: "party" })],
  ];

  it.each(bad)("rejects %s", async (_label, text) => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(text));
    const res = await build(h, cfg(), f.fn).extractDetailed(msg("Call with Jordan Friday."));
    expect(res.path).toBe("rejected");
    expect(res.result).toEqual({ type: "clarify", question: FALLBACK.unclear });
    expect(f.calls).toHaveLength(1);
  });

  it("rejects a response with no output text (refusal only)", async () => {
    const h = harness(db);
    const body = { status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] };
    const f = fakeFetch(() => new Response(JSON.stringify(body), { status: 200 }));
    const res = await build(h, cfg(), f.fn).extractDetailed(msg("Call with Jordan Friday."));
    expect(res.path).toBe("rejected");
  });

  it("rejects a truncated (incomplete) response", async () => {
    const h = harness(db);
    const body = { status: "incomplete", output_text: out({ type: "clarify", question: "?" }), usage: { total_tokens: 210 } };
    const f = fakeFetch(() => new Response(JSON.stringify(body), { status: 200 }));
    const res = await build(h, cfg(), f.fn).extractDetailed(msg("Call with Jordan Friday."));
    expect(res.path).toBe("rejected");
    expect(h.records).toEqual([210]);
  });
});

describe("valid model output mapping", () => {
  let db: DatabaseSync;
  beforeEach(() => { db = openDb(); });

  it("resolves a weekday in code from the message timestamp and keeps the time", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({
      type: "event", title: "Dinner with Maya", dateText: "Friday", timeText: "7 pm", location: "Tamarine", kind: "dinner",
    })));
    const r = await build(h, cfg(), f.fn).extract(msg("Dinner with Maya Friday at 7 pm at Tamarine", NOW));
    expect(r).toEqual({
      type: "event", title: "Dinner with Maya", date: "2027-01-08", time: "19:00", location: "Tamarine", kind: "dinner",
    });
  });

  it("leaves the date undefined when the phrase cannot be resolved, so the flow asks", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "event", title: "Coffee with Jordan", dateText: "sometime soon", timeText: "7" })));
    const r = await build(h, cfg(), f.fn).extract(msg("Maybe coffee with Jordan sometime"));
    expect(r).toEqual({ type: "event", title: "Coffee with Jordan", kind: "other" });
  });

  it("maps a reschedule", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "reschedule", eventHint: "dinner with Maya", timeText: "19:30" })));
    const r = await build(h, cfg(), f.fn).extract(msg("Move dinner with Maya to 7:30"));
    expect(r).toEqual({ type: "reschedule", eventHint: "dinner with Maya", time: "19:30" });
  });

  it("maps clarify to a question", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "clarify", question: "What time Friday?" })));
    const r = await build(h, cfg(), f.fn).extract(msg("Call with Jordan Friday."));
    expect(r).toEqual({ type: "clarify", question: "What time Friday?" });
  });

  it("never returns a model-provided attioId or email it could not validate", async () => {
    const h = harness(db);
    const f = fakeFetch(() => okResponse(out({ type: "note", personName: "Maya Chen", noteText: "Met", email: "maya@example.com" })));
    const r = await build(h, cfg(), f.fn).extract(msg("Met Maya Chen. maya@example.com"));
    expect(r).toEqual({ type: "note", personName: "Maya Chen", noteText: "Met", email: "maya@example.com" });
    expect(r).not.toHaveProperty("attioId");
  });
});

describe("budget limits from shared config", () => {
  it("maps modelCallsPerDay, modelTokensPerMonth, and modelTokensLifetime", () => {
    const c = Config.parse({ modelCallsPerDay: 3, modelTokensPerMonth: 999, modelTokensLifetime: 7 });
    expect(budgetLimitsFrom(c)).toEqual({ dailyCalls: 3, monthlyTokens: 999, lifetimeTokens: 7 });
  });
});
