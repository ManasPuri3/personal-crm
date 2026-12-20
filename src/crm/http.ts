/** Bounded retry policy. Applies only to safe operations (GET reads, idempotent upserts). */
export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}
export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 300, maxDelayMs: 3000 };

export interface HttpDeps {
  fetch: typeof fetch;
  timeoutMs: number;
  retry: RetryPolicy;
  sleep: (ms: number) => Promise<void>;
}

export interface HttpRequest {
  method: "GET" | "POST" | "PATCH";
  url: string;
  headers: Record<string, string>;
  body?: string;
}

type Attempt =
  | { kind: "http"; status: number; json: unknown; retryAfterMs?: number }
  | { kind: "network"; timedOut: boolean };

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wrapper so the injected fetch is never called with a bogus `this` (Workers reject that). */
export function wrapFetch(f: typeof fetch | undefined): typeof fetch {
  if (f) return ((input: RequestInfo | URL, init?: RequestInit) => f(input, init)) as typeof fetch;
  return ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init)) as typeof fetch;
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseRetryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n * 1000 : undefined;
}

/** One HTTP attempt, bounded by a hard timeout even if the injected fetch ignores the abort signal. */
export async function sendOnce(deps: HttpDeps, req: HttpRequest): Promise<Attempt> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Attempt>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: "network", timedOut: true });
    }, deps.timeoutMs);
  });
  const work = (async (): Promise<Attempt> => {
    try {
      const res = await deps.fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: controller.signal,
      });
      const text = await res.text();
      return {
        kind: "http",
        status: res.status,
        json: parseJson(text),
        retryAfterMs: parseRetryAfter(res.headers?.get?.("retry-after") ?? null),
      };
    } catch {
      return { kind: "network", timedOut: controller.signal.aborted };
    }
  })();
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type SafeOutcome =
  | { kind: "ok"; status: number; json: unknown }
  | { kind: "rejected"; status: number }
  | { kind: "exhausted"; status?: number }
  | { kind: "blocked"; sent: boolean };

function backoffMs(policy: RetryPolicy, attempt: number): number {
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
}

/**
 * Safe operation (GET or idempotent upsert): retries 429, 5xx, timeouts and network errors
 * with exponential backoff, up to retry.maxAttempts. `reserve` is consulted before every attempt.
 */
export async function callSafe(
  deps: HttpDeps,
  req: HttpRequest,
  reserve?: () => Promise<boolean>,
): Promise<SafeOutcome> {
  let sent = false;
  for (let attempt = 1; ; attempt++) {
    if (reserve && !(await reserve())) return { kind: "blocked", sent };
    sent = true;
    const a = await sendOnce(deps, req);
    let lastStatus: number | undefined;
    let retryAfterMs: number | undefined;
    if (a.kind === "http") {
      if (a.status >= 200 && a.status < 300) return { kind: "ok", status: a.status, json: a.json };
      if (a.status !== 429 && a.status < 500) return { kind: "rejected", status: a.status };
      lastStatus = a.status;
      retryAfterMs = a.retryAfterMs;
    }
    if (attempt >= deps.retry.maxAttempts) return { kind: "exhausted", status: lastStatus };
    const delay = retryAfterMs ?? backoffMs(deps.retry, attempt);
    await deps.sleep(Math.min(delay, deps.retry.maxDelayMs));
  }
}

export type OnceOutcome =
  | { kind: "ok"; status: number; json: unknown }
  | { kind: "rejected"; status: number } // definitive: provider did not apply the write
  | { kind: "uncertain"; reason: "timeout" | "network" | "server" }
  | { kind: "blocked" };

/**
 * Unsafe operation (creates, notes): exactly one attempt, never retried.
 * Timeouts, network errors, 408 and 5xx are uncertain, since the write may have applied.
 */
export async function callOnce(
  deps: HttpDeps,
  req: HttpRequest,
  reserve?: () => Promise<boolean>,
): Promise<OnceOutcome> {
  if (reserve && !(await reserve())) return { kind: "blocked" };
  const a = await sendOnce(deps, req);
  if (a.kind === "network") return { kind: "uncertain", reason: a.timedOut ? "timeout" : "network" };
  if (a.status >= 200 && a.status < 300) return { kind: "ok", status: a.status, json: a.json };
  if (a.status === 429 || (a.status >= 400 && a.status < 500 && a.status !== 408)) {
    return { kind: "rejected", status: a.status };
  }
  return { kind: "uncertain", reason: "server" };
}

export function describeSafe(o: SafeOutcome): string {
  switch (o.kind) {
    case "ok":
      return `status ${o.status}`;
    case "rejected":
      return `status ${o.status}`;
    case "exhausted":
      return o.status !== undefined ? `status ${o.status} after retries` : "network or timeout after retries";
    case "blocked":
      return "blocked before sending";
  }
}
