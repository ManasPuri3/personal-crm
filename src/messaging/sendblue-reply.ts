import type { ActionResult, Messenger } from "../contracts";
import { INBOUND_TEXT_CAP } from "./sendblue-inbound";

export const SENDBLUE_API_BASE = "https://api.sendblue.com";
const DEFAULT_TIMEOUT_MS = 10_000;

export interface SendblueReplyConfig {
  apiKey: string;
  apiSecret: string;
  /** Shared line used as from_number. Required on free shared-line plans (verified in docs). */
  sharedLine: string;
  /** The only permitted destination. Replies to anyone else are refused without a network call. */
  ownerPhone: string;
  baseUrl?: string;
  timeoutMs?: number;
}

/**
 * Sendblue send adapter.
 *
 * Outcome rules (never claim success that is not confirmed):
 * - 2xx with a message handle and no error status -> succeeded (providerId = message handle).
 * - 2xx without a usable handle, or unparseable body -> uncertain.
 * - 400/401/403/404/422 or body status 'ERROR' -> failed. The provider rejected the request, so nothing was sent.
 * - 429 -> failed. Request-rate limiting rejects the request before processing.
 * - 5xx, timeout, network error, or any other status -> uncertain. The message may have been sent.
 *
 * Uncertain and failed results are never retried here. The caller decides, using the action log.
 * Sendblue's public docs do not describe a send-side idempotency key. The Idempotency-Key header below is
 * sent as a hint only, and the local action log is what prevents duplicate sends (UNVERIFIED provider support).
 */
export class SendblueMessenger implements Messenger {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly cfg: SendblueReplyConfig,
    // Wrapped on purpose: on Workers, calling the global fetch as a method of another object throws "Illegal invocation".
    private readonly fetchImpl: typeof fetch = ((input, init) => fetch(input, init)) as typeof fetch,
  ) {
    this.baseUrl = cfg.baseUrl ?? SENDBLUE_API_BASE;
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async send(to: string, text: string, idempotencyKey: string): Promise<ActionResult> {
    const actionId = idempotencyKey;
    const fail = (status: ActionResult["status"], detail: string, providerId?: string): ActionResult => ({
      actionId, kind: "reply", status, detail, ...(providerId ? { providerId } : {}),
    });

    if (to !== this.cfg.ownerPhone) return fail("failed", "destination not allowlisted");
    if (idempotencyKey.length === 0) return fail("failed", "missing idempotency key");
    if (text.length === 0 || text.length > INBOUND_TEXT_CAP) return fail("failed", "reply text length out of range");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/send-message`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "sb-api-key-id": this.cfg.apiKey,
          "sb-api-secret-key": this.cfg.apiSecret,
          "idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({ number: to, from_number: this.cfg.sharedLine, content: text }),
        signal: controller.signal,
      });
    } catch {
      // Timeout or network failure after the request may have reached Sendblue.
      return fail("uncertain", "send outcome unknown (network or timeout); not retried");
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 500) {
      return fail("uncertain", `send outcome unknown (HTTP ${response.status}); not retried`);
    }
    if (response.status === 429) {
      return fail("failed", "rate limited before processing; safe to retry later");
    }
    if (response.status >= 400) {
      // Only the error key is kept. Provider messages can echo the recipient number.
      const key = await readErrorKey(response);
      return fail("failed", `rejected by provider (HTTP ${response.status}${key ? `, ${key}` : ""})`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return fail("uncertain", "accepted but response unreadable; not retried");
    }
    const parsed = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    if (parsed.status === "ERROR") return fail("failed", "rejected by provider (status ERROR)");
    const handle = parsed.message_handle;
    if (typeof handle === "string" && handle.length > 0) {
      return fail("succeeded", "sent", handle);
    }
    return fail("uncertain", "accepted without a message handle; not retried");
  }
}

async function readErrorKey(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as Record<string, unknown>;
    const key = body.error_key;
    return typeof key === "string" && /^[A-Z_]{1,60}$/.test(key) ? key : undefined;
  } catch {
    return undefined;
  }
}
