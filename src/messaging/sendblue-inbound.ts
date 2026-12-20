import { InboundMessage } from "../contracts";
import { normalizePhone } from "./config";
import type { InboundJob } from "./ports";

/** Contract cap for inbound text (UTF-16 code units). */
export const INBOUND_TEXT_CAP = 1500;

export type NormalizeResult =
  | { kind: "accept"; job: InboundJob }
  | { kind: "ignore"; reason: IgnoreReason };

export type IgnoreReason =
  | "not_object"
  | "outbound_echo"
  | "unexpected_status"
  | "wrong_line"
  | "unapproved_sender"
  | "group_message"
  | "unsupported_message_type"
  | "missing_message_id"
  | "no_text";

/**
 * Field names follow the Sendblue "Received messages" webhook body (verified against the public docs
 * page on 2026-12-19). Fields we rely on but could not confirm for every edge case are noted inline.
 */
export interface SendblueInboundPayload {
  content?: unknown;
  is_outbound?: unknown;
  status?: unknown;
  message_handle?: unknown;
  date_sent?: unknown;
  from_number?: unknown;
  number?: unknown;
  to_number?: unknown;
  media_url?: unknown;
  message_type?: unknown;
  group_id?: unknown;
}

/** Trims text and caps it at INBOUND_TEXT_CAP without splitting a surrogate pair. */
export function capInboundText(raw: string): { text: string; truncated: boolean } {
  const trimmed = raw.trim();
  if (trimmed.length <= INBOUND_TEXT_CAP) return { text: trimmed, truncated: false };
  let cut = trimmed.slice(0, INBOUND_TEXT_CAP);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { text: cut, truncated: true };
}

/**
 * Normalizes a Sendblue webhook body into a queue job, or says why it must be ignored.
 * Pure function: no I/O. Ignored payloads still get a 200 from the ingress so Sendblue does not retry them.
 */
export function normalizeSendblueInbound(
  body: unknown,
  ctx: { ownerPhone: string; sharedLine: string; nowIso: string },
): NormalizeResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { kind: "ignore", reason: "not_object" };
  }
  const p = body as SendblueInboundPayload;

  // Outbound echoes of our own replies arrive on the same receive webhook.
  if (p.is_outbound !== false) return { kind: "ignore", reason: "outbound_echo" };
  if (p.status !== undefined && p.status !== "RECEIVED") return { kind: "ignore", reason: "unexpected_status" };

  // Shared line: the message must be addressed to our line.
  const toLine = normalizePhone(typeof p.to_number === "string" ? p.to_number : undefined);
  if (toLine !== ctx.sharedLine) return { kind: "ignore", reason: "wrong_line" };

  // Allowlist: exactly one approved sender. Email-origin iMessages fail normalizePhone and are rejected.
  const from = normalizePhone(typeof p.from_number === "string" ? p.from_number : undefined);
  if (from !== ctx.ownerPhone) return { kind: "ignore", reason: "unapproved_sender" };
  if (typeof p.number === "string" && p.number !== "" && normalizePhone(p.number) !== from) {
    return { kind: "ignore", reason: "unapproved_sender" };
  }

  // Group chats are out of scope for v1.
  if (typeof p.group_id === "string" && p.group_id !== "") return { kind: "ignore", reason: "group_message" };
  if (p.message_type !== undefined && p.message_type !== "message") {
    return { kind: "ignore", reason: "unsupported_message_type" };
  }

  if (typeof p.message_handle !== "string" || p.message_handle.trim() === "" || p.message_handle.length > 200) {
    return { kind: "ignore", reason: "missing_message_id" };
  }

  // Media-only messages have no text to process. Text plus media is processed as text only.
  if (typeof p.content !== "string") return { kind: "ignore", reason: "no_text" };
  const { text, truncated } = capInboundText(p.content);
  if (text.length === 0) return { kind: "ignore", reason: "no_text" };

  let receivedAtIso = ctx.nowIso;
  if (typeof p.date_sent === "string") {
    const ms = Date.parse(p.date_sent);
    if (!Number.isNaN(ms)) receivedAtIso = new Date(ms).toISOString();
  }

  const candidate = {
    providerMessageId: p.message_handle,
    sender: from,
    receivedAtIso,
    text,
  };
  const parsed = InboundMessage.safeParse(candidate);
  if (!parsed.success) return { kind: "ignore", reason: "no_text" };
  return { kind: "accept", job: { ...parsed.data, truncated } };
}
