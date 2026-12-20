import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboundMessage } from "../contracts";
import { loadMessagingConfig, normalizePhone } from "./config";
import { D1Store, type D1Like } from "./d1-store";
import { actionIdFor, processInbound } from "./consumer";
import { handleSendblueWebhook, MAX_WEBHOOK_BYTES } from "./ingress";
import { capInboundText, normalizeSendblueInbound } from "./sendblue-inbound";
import { SendblueMessenger } from "./sendblue-reply";
import { SENDBLUE_SECRET_HEADER, secretsMatch } from "./security";
import type { InboundJob, JobQueue } from "./ports";
import worker, { SENDBLUE_WEBHOOK_PATH, type Env } from "./worker";

// Synthetic constants only. 555 numbers and a made-up secret.
const OWNER = "+12025550101";
const LINE = "+12025550100";
const SECRET = "synthetic-webhook-secret-0123456789";
const URL_WEBHOOK = `https://worker.example.test${SENDBLUE_WEBHOOK_PATH}`;

// Vite does not treat node:sqlite as a builtin in this version, so load it through require.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => DatabaseSyncType;
};
type DatabaseSync = DatabaseSyncType;

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(HERE, "fixtures", name), "utf8"));
const inboundFixture = () => fixture("sendblue-inbound.synthetic.json");

function openDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(HERE, "..", "..", "migrations", "0001_init.sql"), "utf8"));
  return db;
}

/** D1-shaped adapter over node:sqlite. Runs the real migration SQL, so conditional writes behave as in D1. */
function asD1(db: DatabaseSync): D1Like {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      return {
        bind(...values: unknown[]) {
          const args = values as SQLInputValue[];
          return {
            async run() {
              const r = stmt.run(...args);
              return { meta: { changes: Number(r.changes) } };
            },
            async first<T>() {
              return (stmt.get(...args) as unknown as T | undefined) ?? null;
            },
          };
        },
      };
    },
  };
}

function memoryQueue(opts: { failSend?: boolean } = {}) {
  const sent: InboundJob[] = [];
  const queue: JobQueue = {
    async send(job) {
      if (opts.failSend) throw new Error("queue unavailable (synthetic)");
      sent.push(job);
    },
  };
  return { sent, queue };
}

function webhookRequest(body: unknown, opts: { secret?: string | null; raw?: string; method?: string } = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.secret !== null) headers[SENDBLUE_SECRET_HEADER] = opts.secret ?? SECRET;
  return new Request(URL_WEBHOOK, {
    method: opts.method ?? "POST",
    headers,
    body: opts.method === "GET" ? undefined : (opts.raw ?? JSON.stringify(body)),
  });
}

function ingressDeps(db: DatabaseSync, queue: JobQueue) {
  return {
    ownerPhone: OWNER,
    sharedLine: LINE,
    webhookSecret: SECRET,
    receipts: new D1Store(asD1(db)),
    queue,
    now: () => new Date("2027-01-05T18:00:05.000Z"),
  };
}

const count = (db: DatabaseSync, sql: string): number =>
  Number((db.prepare(sql).get() as { n: number }).n);

let db: DatabaseSync;
beforeEach(() => {
  db = openDb();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  db.close();
});

describe("webhook security", () => {
  it("accepts only the exact secret, compared in constant time", async () => {
    expect(await secretsMatch(SECRET, SECRET)).toBe(true);
    expect(await secretsMatch(SECRET + "x", SECRET)).toBe(false);
    expect(await secretsMatch(SECRET.slice(1), SECRET)).toBe(false);
    expect(await secretsMatch("", SECRET)).toBe(false);
    expect(await secretsMatch(null, SECRET)).toBe(false);
    expect(await secretsMatch(SECRET, "")).toBe(false);
  });

  it("rejects a bad secret with 401 and does no work", async () => {
    const { sent, queue } = memoryQueue();
    const res = await handleSendblueWebhook(webhookRequest(inboundFixture(), { secret: "wrong-secret" }), ingressDeps(db, queue));
    expect(res.status).toBe(401);
    expect(sent).toHaveLength(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM receipts")).toBe(0);
  });

  it("rejects a missing secret header with 401 and does no work", async () => {
    const { sent, queue } = memoryQueue();
    const res = await handleSendblueWebhook(webhookRequest(inboundFixture(), { secret: null }), ingressDeps(db, queue));
    expect(res.status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  it("checks the secret before reading or parsing the body", async () => {
    const { sent, queue } = memoryQueue();
    const res = await handleSendblueWebhook(
      webhookRequest(null, { secret: "nope", raw: "{not json" }),
      ingressDeps(db, queue),
    );
    expect(res.status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  it("rejects non-POST methods", async () => {
    const { sent, queue } = memoryQueue();
    const res = await handleSendblueWebhook(webhookRequest(null, { method: "GET" }), ingressDeps(db, queue));
    expect(res.status).toBe(405);
    expect(sent).toHaveLength(0);
  });

  it("fails closed when configuration is missing, naming only the variables", () => {
    const loaded = loadMessagingConfig({ OWNER_PHONE: "+12025550101", SENDBLUE_SHARED_LINE: "not-a-phone" });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.missing).toEqual(expect.arrayContaining(["SENDBLUE_SHARED_LINE", "SENDBLUE_WEBHOOK_SECRET"]));
      expect(JSON.stringify(loaded)).not.toContain("+12025550101");
    }
  });

  it("normalizes phone numbers to E.164 and rejects malformed ones", () => {
    expect(normalizePhone("+1 (202) 555-0101")).toBe("+12025550101");
    expect(normalizePhone("2025550101")).toBeUndefined();
    expect(normalizePhone("person@example.test")).toBeUndefined();
  });
});

describe("ingress filtering", () => {
  it("ignores an unapproved sender with a 200 and enqueues nothing", async () => {
    const { sent, queue } = memoryQueue();
    const res = await handleSendblueWebhook(webhookRequest(fixture("sendblue-unapproved-sender.synthetic.json")), ingressDeps(db, queue));
    expect(res.status).toBe(200);
    expect((await res.json()) as { outcome: string }).toMatchObject({ outcome: "ignored" });
    expect(sent).toHaveLength(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM receipts")).toBe(0);
  });

  it("ignores an email-origin sender even when the text is otherwise valid", async () => {
    const { sent, queue } = memoryQueue();
    const payload = { ...inboundFixture(), from_number: "person@example.test", number: "person@example.test" };
    const res = await handleSendblueWebhook(webhookRequest(payload), ingressDeps(db, queue));
    expect((await res.json()) as { outcome: string }).toMatchObject({ outcome: "ignored" });
    expect(sent).toHaveLength(0);
  });

  it("ignores outbound echoes of our own replies", async () => {
    const { sent, queue } = memoryQueue();
    const res = await handleSendblueWebhook(webhookRequest(fixture("sendblue-outbound-echo.synthetic.json")), ingressDeps(db, queue));
    expect((await res.json()) as { outcome: string }).toMatchObject({ outcome: "ignored" });
    expect(sent).toHaveLength(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM receipts")).toBe(0);
  });

  it("ignores group messages and messages to a line other than the shared line", () => {
    const base = { ctx: { ownerPhone: OWNER, sharedLine: LINE, nowIso: "2027-01-05T18:00:05.000Z" } };
    const group = normalizeSendblueInbound(fixture("sendblue-group-message.synthetic.json"), base.ctx);
    expect(group).toEqual({ kind: "ignore", reason: "group_message" });
    const otherLine = normalizeSendblueInbound({ ...inboundFixture(), to_number: "+12025550109" }, base.ctx);
    expect(otherLine).toEqual({ kind: "ignore", reason: "wrong_line" });
  });

  it("ignores unsupported payloads: media-only, empty text, missing id, non-object", () => {
    const ctx = { ownerPhone: OWNER, sharedLine: LINE, nowIso: "2027-01-05T18:00:05.000Z" };
    expect(normalizeSendblueInbound({ ...inboundFixture(), content: "", media_url: "https://cdn.example.test/x.jpg" }, ctx))
      .toEqual({ kind: "ignore", reason: "no_text" });
    expect(normalizeSendblueInbound({ ...inboundFixture(), content: "   " }, ctx)).toEqual({ kind: "ignore", reason: "no_text" });
    expect(normalizeSendblueInbound({ ...inboundFixture(), message_handle: undefined }, ctx))
      .toEqual({ kind: "ignore", reason: "missing_message_id" });
    expect(normalizeSendblueInbound(["array"], ctx)).toEqual({ kind: "ignore", reason: "not_object" });
    expect(normalizeSendblueInbound("ping", ctx)).toEqual({ kind: "ignore", reason: "not_object" });
  });

  it("returns 400 for malformed JSON and 413 for oversized bodies", async () => {
    const { queue } = memoryQueue();
    const bad = await handleSendblueWebhook(webhookRequest(null, { raw: "{not json" }), ingressDeps(db, queue));
    expect(bad.status).toBe(400);
    const huge = await handleSendblueWebhook(
      webhookRequest(null, { raw: "x".repeat(MAX_WEBHOOK_BYTES + 1) }),
      ingressDeps(db, queue),
    );
    expect(huge.status).toBe(413);
  });
});

describe("dedupe and enqueue", () => {
  it("enqueues a valid owner message exactly once, normalized to the contract", async () => {
    const { sent, queue } = memoryQueue();
    const res = await handleSendblueWebhook(webhookRequest(inboundFixture()), ingressDeps(db, queue));
    expect(res.status).toBe(200);
    expect((await res.json()) as { outcome: string }).toMatchObject({ outcome: "enqueued" });
    expect(sent).toHaveLength(1);
    const job = sent[0] as InboundJob;
    expect(InboundMessage.safeParse(job).success).toBe(true);
    expect(job).toEqual({
      providerMessageId: "00000000-0000-4000-8000-000000000001",
      sender: OWNER,
      receivedAtIso: "2027-01-05T18:00:00.000Z",
      text: "ping",
      truncated: false,
    });
    expect(count(db, "SELECT COUNT(*) AS n FROM receipts WHERE status = 'queued'")).toBe(1);
  });

  it("does not enqueue a duplicate delivery of the same provider message id", async () => {
    const { sent, queue } = memoryQueue();
    const deps = ingressDeps(db, queue);
    const first = await handleSendblueWebhook(webhookRequest(inboundFixture()), deps);
    const second = await handleSendblueWebhook(webhookRequest(inboundFixture()), deps);
    const third = await handleSendblueWebhook(webhookRequest(inboundFixture()), deps);
    expect((await first.json()) as { outcome: string }).toMatchObject({ outcome: "enqueued" });
    expect((await second.json()) as { outcome: string }).toMatchObject({ outcome: "duplicate" });
    expect((await third.json()) as { outcome: string }).toMatchObject({ outcome: "duplicate" });
    expect(sent).toHaveLength(1);
    expect(count(db, "SELECT COUNT(*) AS n FROM receipts")).toBe(1);
  });

  it("rolls back the receipt when enqueue fails, so the provider retry is processed once", async () => {
    const failing = memoryQueue({ failSend: true });
    const res = await handleSendblueWebhook(webhookRequest(inboundFixture()), ingressDeps(db, failing.queue));
    expect(res.status).toBe(500);
    expect(count(db, "SELECT COUNT(*) AS n FROM receipts")).toBe(0);

    const healthy = memoryQueue();
    const retry = await handleSendblueWebhook(webhookRequest(inboundFixture()), ingressDeps(db, healthy.queue));
    expect((await retry.json()) as { outcome: string }).toMatchObject({ outcome: "enqueued" });
    expect(healthy.sent).toHaveLength(1);
  });

  it("caps text at 1500 characters, flags truncation, and never splits a surrogate pair", () => {
    const ctx = { ownerPhone: OWNER, sharedLine: LINE, nowIso: "2027-01-05T18:00:05.000Z" };
    const long = normalizeSendblueInbound({ ...inboundFixture(), content: "a".repeat(1600) }, ctx);
    expect(long.kind).toBe("accept");
    if (long.kind === "accept") {
      expect(long.job.text.length).toBe(1500);
      expect(long.job.truncated).toBe(true);
    }
    const emoji = capInboundText("a".repeat(1499) + "\u{1F600}");
    expect(emoji.truncated).toBe(true);
    expect(emoji.text.length).toBe(1499);
    expect(() => [...emoji.text]).not.toThrow();
    expect(emoji.text.charCodeAt(emoji.text.length - 1)).toBeLessThan(0xd800);
  });
});

describe("consumer: ping to pong", () => {
  function messengerFake(result: { status: "succeeded" | "failed" | "uncertain"; providerId?: string } = { status: "succeeded", providerId: "reply-handle-1" }) {
    const send = vi.fn(async (to: string, _text: string, key: string) => ({
      actionId: key,
      kind: "reply",
      status: result.status,
      providerId: result.providerId,
      detail: "fake",
    }));
    return { send, messenger: { send } };
  }

  const job = (text = "ping"): InboundJob => ({
    providerMessageId: "00000000-0000-4000-8000-0000000000a1",
    sender: OWNER,
    receivedAtIso: "2027-01-05T18:00:00.000Z",
    text,
    truncated: false,
  });

  async function seedReceipt(j: InboundJob) {
    const store = new D1Store(asD1(db));
    await store.insertIfNew(j.providerMessageId, j.receivedAtIso, j.text);
  }

  it("replies pong once, completes the receipt, and clears the stored body", async () => {
    const j = job();
    await seedReceipt(j);
    const { send, messenger } = messengerFake();
    const store = new D1Store(asD1(db));
    const deps = { ownerPhone: OWNER, owner: "test-1", receipts: store, actions: store, messenger };

    expect(await processInbound(j, deps)).toBe("done");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toBe(OWNER);
    expect(send.mock.calls[0]?.[1]).toBe("pong");
    expect(count(db, "SELECT COUNT(*) AS n FROM receipts WHERE status = 'done' AND body IS NULL")).toBe(1);
    expect(count(db, "SELECT COUNT(*) AS n FROM actions WHERE status = 'succeeded' AND provider_id = 'reply-handle-1'")).toBe(1);

    // Redelivered job after completion: skipped, no second reply.
    expect(await processInbound(j, deps)).toBe("skipped");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("matches ping case-insensitively with surrounding whitespace", async () => {
    const j = job("  PiNg ");
    await seedReceipt(j);
    const { send, messenger } = messengerFake();
    const store = new D1Store(asD1(db));
    await processInbound(j, { ownerPhone: OWNER, owner: "t", receipts: store, actions: store, messenger });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not run a second consumer while another holds the lease", async () => {
    const j = job();
    await seedReceipt(j);
    const store = new D1Store(asD1(db));
    const nowIso = "2027-01-05T18:00:05.000Z";
    expect(await store.claim(j.providerMessageId, "holder", nowIso, "2027-01-05T18:02:05.000Z")).toBe(true);
    const { send, messenger } = messengerFake();
    const outcome = await processInbound(j, {
      ownerPhone: OWNER, owner: "second", receipts: store, actions: store, messenger,
      now: () => new Date(nowIso),
    });
    expect(outcome).toBe("retry");
    expect(send).not.toHaveBeenCalled();
  });

  it("takes over an expired lease", async () => {
    const j = job();
    await seedReceipt(j);
    const store = new D1Store(asD1(db));
    await store.claim(j.providerMessageId, "crashed", "2027-01-05T18:00:00.000Z", "2027-01-05T18:01:00.000Z");
    const { send, messenger } = messengerFake();
    const outcome = await processInbound(j, {
      ownerPhone: OWNER, owner: "fresh", receipts: store, actions: store, messenger,
      now: () => new Date("2027-01-05T18:05:00.000Z"),
    });
    expect(outcome).toBe("done");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("records an uncertain provider outcome and never resends it", async () => {
    const j = job();
    await seedReceipt(j);
    const store = new D1Store(asD1(db));
    const { send, messenger } = messengerFake({ status: "uncertain" });
    const deps = { ownerPhone: OWNER, owner: "t", receipts: store, actions: store, messenger };
    expect(await processInbound(j, deps)).toBe("done");
    expect(count(db, "SELECT COUNT(*) AS n FROM actions WHERE status = 'uncertain'")).toBe(1);

    // A later redelivery of the same job must not resend (the receipt is done, but also test the action guard directly).
    await store.complete(j.providerMessageId);
    db.prepare("UPDATE receipts SET status = 'queued' WHERE provider_msg_id = ?").run(j.providerMessageId);
    expect(await processInbound(j, deps)).toBe("done");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("marks an action left 'executing' by a crash as uncertain without resending", async () => {
    const j = job();
    await seedReceipt(j);
    const actionId = await actionIdFor(j.providerMessageId, 0, "reply");
    db.prepare("INSERT INTO actions (action_id, job_id, kind, status, updated_at) VALUES (?, ?, 'reply', 'executing', ?)")
      .run(actionId, j.providerMessageId, "2027-01-05T18:00:00.000Z");
    const { send, messenger } = messengerFake();
    const store = new D1Store(asD1(db));
    expect(await processInbound(j, { ownerPhone: OWNER, owner: "t", receipts: store, actions: store, messenger })).toBe("done");
    expect(send).not.toHaveBeenCalled();
    expect(count(db, "SELECT COUNT(*) AS n FROM actions WHERE action_id = '" + actionId + "' AND status = 'uncertain'")).toBe(1);
  });

  it("allows a retry only after a definitive failed send", async () => {
    const j = job();
    await seedReceipt(j);
    const store = new D1Store(asD1(db));
    const failed = messengerFake({ status: "failed" });
    await processInbound(j, { ownerPhone: OWNER, owner: "t", receipts: store, actions: store, messenger: failed.messenger });
    expect(failed.send).toHaveBeenCalledTimes(1);
    db.prepare("UPDATE receipts SET status = 'queued' WHERE provider_msg_id = ?").run(j.providerMessageId);
    const ok = messengerFake();
    expect(await processInbound(j, { ownerPhone: OWNER, owner: "t2", receipts: store, actions: store, messenger: ok.messenger })).toBe("done");
    expect(ok.send).toHaveBeenCalledTimes(1);
  });

  it("releases non-ping jobs for retry when no route is wired, and routes them when one is", async () => {
    const j = { ...job("Met Maya Chen at the meetup."), providerMessageId: "00000000-0000-4000-8000-0000000000b2" };
    await seedReceipt(j);
    const store = new D1Store(asD1(db));
    const { send, messenger } = messengerFake();
    const deps = { ownerPhone: OWNER, owner: "t", receipts: store, actions: store, messenger };
    expect(await processInbound(j, deps)).toBe("retry");
    expect(await store.status(j.providerMessageId)).toBe("queued");
    expect(send).not.toHaveBeenCalled();

    const route = vi.fn(async () => undefined);
    expect(await processInbound(j, { ...deps, route })).toBe("done");
    expect(route).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a job whose sender is not the owner, without touching the receipt", async () => {
    const j = { ...job(), sender: "+12025550199" };
    await seedReceipt({ ...j, sender: OWNER });
    const { send, messenger } = messengerFake();
    const store = new D1Store(asD1(db));
    expect(await processInbound(j, { ownerPhone: OWNER, owner: "t", receipts: store, actions: store, messenger })).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
    expect(await store.status(j.providerMessageId)).toBe("queued");
  });
});

describe("sendblue reply adapter", () => {
  const cfg = { apiKey: "synthetic-key-id", apiSecret: "synthetic-key-secret", sharedLine: LINE, ownerPhone: OWNER };
  const jsonRes = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("sends from the shared line with auth headers and reports success only with a handle", async () => {
    const fetchFn = vi.fn(async () => jsonRes(200, { status: "QUEUED", message_handle: "reply-handle-9", from_number: LINE }));
    const messenger = new SendblueMessenger(cfg, fetchFn as unknown as typeof fetch);
    const res = await messenger.send(OWNER, "pong", "key-abc");
    expect(res).toMatchObject({ actionId: "key-abc", kind: "reply", status: "succeeded", providerId: "reply-handle-9" });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.sendblue.com/api/send-message");
    const headers = init.headers as Record<string, string>;
    expect(headers["sb-api-key-id"]).toBe("synthetic-key-id");
    expect(headers["sb-api-secret-key"]).toBe("synthetic-key-secret");
    expect(headers["idempotency-key"]).toBe("key-abc");
    expect(JSON.parse(init.body as string)).toEqual({ number: OWNER, from_number: LINE, content: "pong" });
  });

  it("never claims success without a message handle", async () => {
    const messenger = new SendblueMessenger(cfg, (async () => jsonRes(200, { status: "QUEUED" })) as unknown as typeof fetch);
    expect((await messenger.send(OWNER, "pong", "k")).status).toBe("uncertain");
  });

  it("treats a 2xx body with status ERROR as failed", async () => {
    const messenger = new SendblueMessenger(cfg, (async () => jsonRes(200, { status: "ERROR" })) as unknown as typeof fetch);
    expect((await messenger.send(OWNER, "pong", "k")).status).toBe("failed");
  });

  it("marks a definitive 4xx rejection as failed and keeps only the error key in detail", async () => {
    const messenger = new SendblueMessenger(
      cfg,
      (async () => jsonRes(400, { status: "ERROR", error_key: "PRE_REPLY_LIMIT_REACHED", error_message: `to ${OWNER}` })) as unknown as typeof fetch,
    );
    const res = await messenger.send(OWNER, "pong", "k");
    expect(res.status).toBe("failed");
    expect(res.detail).toContain("PRE_REPLY_LIMIT_REACHED");
    expect(res.detail).not.toContain(OWNER);
  });

  it("treats 429 as failed (rejected before processing)", async () => {
    const messenger = new SendblueMessenger(cfg, (async () => new Response("", { status: 429 })) as unknown as typeof fetch);
    expect((await messenger.send(OWNER, "pong", "k")).status).toBe("failed");
  });

  it("treats 5xx as uncertain and does not retry", async () => {
    const fetchFn = vi.fn(async () => new Response("", { status: 503 }));
    const messenger = new SendblueMessenger(cfg, fetchFn as unknown as typeof fetch);
    expect((await messenger.send(OWNER, "pong", "k")).status).toBe("uncertain");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("treats a thrown network error as uncertain and does not retry", async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError("socket reset (synthetic)");
    });
    const messenger = new SendblueMessenger(cfg, fetchFn as unknown as typeof fetch);
    expect((await messenger.send(OWNER, "pong", "k")).status).toBe("uncertain");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("treats a timeout as uncertain", async () => {
    const hang = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const messenger = new SendblueMessenger({ ...cfg, timeoutMs: 5 }, hang as unknown as typeof fetch);
    expect((await messenger.send(OWNER, "pong", "k")).status).toBe("uncertain");
  });

  it("refuses any destination other than the owner without a network call", async () => {
    const fetchFn = vi.fn(async () => jsonRes(200, { message_handle: "x" }));
    const messenger = new SendblueMessenger(cfg, fetchFn as unknown as typeof fetch);
    const res = await messenger.send("+12025550199", "pong", "k");
    expect(res.status).toBe("failed");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses replies over the 1500 character cap", async () => {
    const fetchFn = vi.fn(async () => jsonRes(200, { message_handle: "x" }));
    const messenger = new SendblueMessenger(cfg, fetchFn as unknown as typeof fetch);
    expect((await messenger.send(OWNER, "x".repeat(1501), "k")).status).toBe("failed");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("worker wiring (mocks only)", () => {
  const env = (queue: { send: (job: InboundJob) => Promise<void> }): Env =>
    ({
      DB: asD1(db) as unknown as D1Database,
      INBOUND_QUEUE: queue as unknown as Queue<InboundJob>,
      OWNER_PHONE: OWNER,
      SENDBLUE_SHARED_LINE: LINE,
      SENDBLUE_WEBHOOK_SECRET: SECRET,
      SENDBLUE_API_KEY: "synthetic-key-id",
      SENDBLUE_API_SECRET: "synthetic-key-secret",
    }) as Env;

  it("returns 404 for other paths and 500 when configuration is missing", async () => {
    const q = { send: vi.fn(async (_job: InboundJob) => undefined) };
    const notFound = await worker.fetch(new Request("https://worker.example.test/other", { method: "POST" }), env(q));
    expect(notFound.status).toBe(404);
    const misconfigured = await worker.fetch(webhookRequest(inboundFixture()), { ...env(q), SENDBLUE_API_KEY: undefined });
    expect(misconfigured.status).toBe(500);
    expect(q.send).not.toHaveBeenCalled();
  });

  it("webhook enqueues, and the queue handler replies pong through the Sendblue adapter once", async () => {
    const q = { send: vi.fn(async (_job: InboundJob) => undefined) };
    const res = await worker.fetch(webhookRequest(inboundFixture()), env(q));
    expect((await res.json()) as { outcome: string }).toMatchObject({ outcome: "enqueued" });
    expect(q.send).toHaveBeenCalledTimes(1);

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ message_handle: "reply-handle-7" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const body = q.send.mock.calls[0]?.[0] as InboundJob;
    const acks: string[] = [];
    const batch = {
      messages: [
        { id: "msg-1", body, ack: () => acks.push("ack"), retry: () => acks.push("retry") },
        { id: "msg-1-dup", body, ack: () => acks.push("ack"), retry: () => acks.push("retry") },
      ],
    };
    await worker.queue(batch as unknown as MessageBatch<InboundJob>, env(q));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(acks).toEqual(["ack", "ack"]);
    const sent = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(sent).toEqual({ number: OWNER, from_number: LINE, content: "pong" });
  });
});

describe("default fetch binding (Workers runtime rule)", () => {
  it("SendblueMessenger calls the global fetch with no `this`, so it cannot throw Illegal invocation", async () => {
    const real = globalThis.fetch;
    let seenThis: unknown = "unset";
    // workerd throws when the global fetch is invoked with any `this` other than undefined/globalThis.
    globalThis.fetch = function (this: unknown) {
      seenThis = this;
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(new Response(JSON.stringify({ status: "QUEUED", message_handle: "h-1" }), { status: 200 }));
    } as typeof fetch;
    try {
      const m = new SendblueMessenger({ apiKey: "k", apiSecret: "s", sharedLine: "+12025550100", ownerPhone: "+12025550101" });
      const r = await m.send("+12025550101", "pong", "reply:test");
      expect(r.status).toBe("succeeded");
      expect(seenThis === undefined || seenThis === globalThis).toBe(true);
    } finally {
      globalThis.fetch = real;
    }
  });
});
