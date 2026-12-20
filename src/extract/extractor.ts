import type { Budget, Extractor, InboundMessage, Intent, LocalCommand } from "../contracts";
import { type ExtractConfig, LIMITS } from "./config";
import { FALLBACK, clarify } from "./fallback";
import { parseLocalCommand } from "./local";
import {
  ModelOutput, PendingHint, buildRequestBody, preflightReservation, toIntent,
} from "./model-io";

export type ExtractPath =
  | "local"            // zero-model command
  | "model"            // one model call, valid Intent returned
  | "unavailable"      // AI disabled, no key, or a cap was hit: no model request
  | "too_long"         // inbound over the input cap: no model request
  | "empty"            // blank message: no model request
  | "rejected";        // model call made but output invalid, truncated, or unparseable

export interface ExtractResult {
  result: Intent | LocalCommand;
  path: ExtractPath;
  /** Number of HTTP requests sent to the model provider (0 or 1). */
  modelCalls: 0 | 1;
}

export interface ModelExtractorOptions {
  config: ExtractConfig;
  /** Secret. Never placed in the request body, logs, or results. */
  apiKey: string | undefined;
  /** Injected fetch so tests never reach the network. */
  fetch: typeof fetch;
  budget: Budget;
  /** Abort after this many ms, default from config. */
  timeoutMs?: number;
}

/**
 * Extractor for free text. Local commands never reach the model. Free text gets at most
 * one request, gated by the budget. Any gate failure returns a deterministic reply.
 */
export class ModelExtractor implements Extractor {
  constructor(private readonly opts: ModelExtractorOptions) {}

  async extract(msg: InboundMessage, pendingHint?: unknown): Promise<Intent | LocalCommand> {
    return (await this.extractDetailed(msg, pendingHint)).result;
  }

  async extractDetailed(msg: InboundMessage, pendingHint?: unknown): Promise<ExtractResult> {
    const local = parseLocalCommand(msg.text);
    if (local) return { result: local, path: "local", modelCalls: 0 };

    if (msg.text.length > LIMITS.maxInboundChars) {
      return { result: clarify(FALLBACK.tooLong), path: "too_long", modelCalls: 0 };
    }
    if (msg.text.trim() === "") {
      return { result: clarify(FALLBACK.unclear), path: "empty", modelCalls: 0 };
    }
    const { config, apiKey } = this.opts;
    if (!config.aiEnabled || !apiKey) {
      return { result: clarify(FALLBACK.unavailable), path: "unavailable", modelCalls: 0 };
    }

    const hint = PendingHint.safeParse(pendingHint);
    const body = buildRequestBody({
      model: config.openaiModel,
      message: msg.text,
      pending: hint.success ? hint.data : undefined,
    });

    // Preflight: reserve before any request. A false return means a cap is hit.
    const reserved = await this.opts.budget.reserve(preflightReservation(body));
    if (!reserved) {
      return { result: clarify(FALLBACK.unavailable), path: "unavailable", modelCalls: 0 };
    }

    // Exactly one record() per successful reserve, on every path below.
    let usage: number | null = null;
    let outcome: { intent: Intent; path: "model" } | { path: "rejected" | "unavailable" };
    try {
      const res = await this.call(body, apiKey);
      if (!res.ok) {
        // Non-2xx: billing unknown, so the reservation is kept (usage stays null).
        outcome = { path: "unavailable" };
      } else {
        const json: unknown = await res.json();
        usage = readTotalTokens(json);
        outcome = parseModelJson(json, msg, config.timeZone);
      }
    } catch {
      // Network error or timeout: usage unknown, reservation kept.
      outcome = { path: "unavailable" };
    } finally {
      await this.opts.budget.record(usage);
    }

    if ("intent" in outcome) return { result: outcome.intent, path: "model", modelCalls: 1 };
    if (outcome.path === "unavailable") {
      return { result: clarify(FALLBACK.unavailable), path: "unavailable", modelCalls: 1 };
    }
    return { result: clarify(FALLBACK.unclear), path: "rejected", modelCalls: 1 };
  }

  private call(body: Record<string, unknown>, apiKey: string): Promise<Response> {
    const { config } = this.opts;
    const url = `${config.openaiBaseUrl.replace(/\/+$/, "")}/responses`;
    const timeoutMs = this.opts.timeoutMs ?? config.openaiTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return this.opts
      .fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      .finally(() => clearTimeout(timer));
  }
}

/** Total tokens from the Responses usage block. Returns null when usage is absent or malformed. */
export function readTotalTokens(json: unknown): number | null {
  if (typeof json !== "object" || json === null) return null;
  const usage = (json as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) return null;
  const u = usage as { total_tokens?: unknown; input_tokens?: unknown; output_tokens?: unknown };
  if (typeof u.total_tokens === "number" && Number.isFinite(u.total_tokens) && u.total_tokens >= 0) {
    return u.total_tokens;
  }
  if (typeof u.input_tokens === "number" && typeof u.output_tokens === "number") {
    return u.input_tokens + u.output_tokens;
  }
  return null;
}

/** Output text from a Responses payload. Null when no text part exists (for example a refusal). */
export function readOutputText(json: unknown): string | null {
  if (typeof json !== "object" || json === null) return null;
  const body = json as { output_text?: unknown; output?: unknown; status?: unknown };
  if (body.status === "incomplete") return null; // truncated at max_output_tokens
  if (typeof body.output_text === "string") return body.output_text;
  if (!Array.isArray(body.output)) return null;
  for (const item of body.output as unknown[]) {
    const content = (item as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content as unknown[]) {
      const p = part as { type?: unknown; text?: unknown };
      if (p?.type === "output_text" && typeof p.text === "string") return p.text;
    }
  }
  return null;
}

type ParseOutcome = { intent: Intent; path: "model" } | { path: "rejected" };

function parseModelJson(json: unknown, msg: InboundMessage, timeZone: string): ParseOutcome {
  const text = readOutputText(json);
  if (text === null) return { path: "rejected" };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { path: "rejected" };
  }
  const out = ModelOutput.safeParse(raw);
  if (!out.success) return { path: "rejected" };
  const intent = toIntent(out.data, msg, timeZone);
  return intent ? { intent, path: "model" } : { path: "rejected" };
}
