import { secretsMatch, SENDBLUE_SECRET_HEADER } from "./security";
import { normalizeSendblueInbound } from "./sendblue-inbound";
import type { JobQueue, ReceiptStore } from "./ports";

/** Largest webhook body accepted. Real inbound payloads are a few KB. */
export const MAX_WEBHOOK_BYTES = 32 * 1024;

export interface IngressDeps {
  ownerPhone: string;
  sharedLine: string;
  webhookSecret: string;
  receipts: ReceiptStore;
  queue: JobQueue;
  now?: () => Date;
  /** Override only for tests. Defaults to SENDBLUE_SECRET_HEADER. */
  secretHeader?: string;
}

export type IngressOutcome =
  | "enqueued"
  | "duplicate"
  | "ignored"
  | "unauthorized"
  | "bad_request"
  | "too_large"
  | "method_not_allowed"
  | "enqueue_failed";

/** Ack body is intentionally generic: no sender, text, or ids are echoed back. */
function respond(status: number, outcome: IngressOutcome): Response {
  return new Response(JSON.stringify({ status: outcome === "unauthorized" ? "ERROR" : "OK", outcome }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function readBodyWithCap(request: Request): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_WEBHOOK_BYTES) return null;
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > MAX_WEBHOOK_BYTES) return null;
  return new TextDecoder().decode(buffer);
}

/**
 * Sendblue receive-webhook ingress.
 * Order: method, secret (constant time, before any parsing), body size and JSON, normalize and allowlist,
 * dedupe by provider message id, enqueue. Any failure before enqueue rolls the receipt back so the
 * provider's retry is processed. Ignored payloads return 200 so the provider does not retry them.
 */
export async function handleSendblueWebhook(request: Request, deps: IngressDeps): Promise<Response> {
  if (request.method !== "POST") return respond(405, "method_not_allowed");

  const header = deps.secretHeader ?? SENDBLUE_SECRET_HEADER;
  const authorized = await secretsMatch(request.headers.get(header), deps.webhookSecret);
  if (!authorized) return respond(401, "unauthorized");

  const raw = await readBodyWithCap(request);
  if (raw === null) return respond(413, "too_large");

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return respond(400, "bad_request");
  }

  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const normalized = normalizeSendblueInbound(body, {
    ownerPhone: deps.ownerPhone,
    sharedLine: deps.sharedLine,
    nowIso,
  });
  if (normalized.kind === "ignore") {
    // Logged as a reason code only. No sender, text, or ids.
    console.log(JSON.stringify({ event: "inbound_ignored", reason: normalized.reason }));
    return respond(200, "ignored");
  }

  const job = normalized.job;
  const isNew = await deps.receipts.insertIfNew(job.providerMessageId, job.receivedAtIso, job.text);
  if (!isNew) return respond(200, "duplicate");

  try {
    await deps.queue.send(job);
  } catch {
    // Roll back so the provider's retry is not mistaken for a duplicate. 500 triggers provider retry.
    try {
      await deps.receipts.remove(job.providerMessageId);
    } catch {
      console.log(JSON.stringify({ event: "receipt_rollback_failed" }));
    }
    console.log(JSON.stringify({ event: "enqueue_failed" }));
    return respond(500, "enqueue_failed");
  }
  return respond(200, "enqueued");
}
