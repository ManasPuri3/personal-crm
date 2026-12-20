import type { ActionResult, Messenger } from "../contracts";
import { leaseUntilIso } from "./d1-store";
import type { ActionLog, InboundJob, ReceiptStore } from "./ports";

export type JobOutcome =
  | "done"        // handled, receipt completed, safe to ack
  | "skipped"     // already done by an earlier delivery, safe to ack
  | "retry";      // another consumer holds the lease or handling failed, safe to retry

export interface ConsumerDeps {
  /** Only messages from this sender are processed. Re-checked here as defense in depth. */
  ownerPhone: string;
  /** Opaque lease owner name, unique per consumer invocation. */
  owner: string;
  receipts: ReceiptStore;
  actions: ActionLog;
  messenger: Messenger;
  /**
   * Hook for everything other than `ping`. The lead wires orchestration here. It must persist its own
   * action rows before side effects. When absent, non-ping jobs are released for retry rather than dropped.
   */
  route?: (job: InboundJob) => Promise<void>;
  now?: () => Date;
}

/** Stable, non-reversible action id: hash of job id, step index, and kind (matches the actions table comment). */
export async function actionIdFor(jobId: string, index: number, kind: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${jobId}|${index}|${kind}`));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

export function isPing(text: string): boolean {
  return text.trim().toLowerCase() === "ping";
}

/**
 * Processes one inbound job exactly once per intent.
 * 1. Skip if the receipt is already done.
 * 2. Take the lease. A second concurrent delivery gets 'retry' while the first holds it.
 * 3. Handle ping locally with a zero-model reply, persisting the action before the send.
 * 4. Complete the receipt, which clears the stored body.
 */
export async function processInbound(job: InboundJob, deps: ConsumerDeps): Promise<JobOutcome> {
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();

  if (job.sender !== deps.ownerPhone) {
    // Cannot happen through the ingress. Drop without touching the receipt.
    console.log(JSON.stringify({ event: "job_sender_mismatch" }));
    return "skipped";
  }

  const current = await deps.receipts.status(job.providerMessageId);
  if (current === "done") return "skipped";

  const claimed = await deps.receipts.claim(job.providerMessageId, deps.owner, nowIso, leaseUntilIso(nowIso));
  if (!claimed) return "retry";

  try {
    if (isPing(job.text)) {
      await replyOnce(job, "pong", deps, nowIso);
    } else if (deps.route) {
      await deps.route(job);
    } else {
      await deps.receipts.release(job.providerMessageId, deps.owner);
      console.log(JSON.stringify({ event: "no_route_for_job" }));
      return "retry";
    }
  } catch (err) {
    await deps.receipts.release(job.providerMessageId, deps.owner);
    console.log(JSON.stringify({ event: "job_failed", error: err instanceof Error ? err.name : "unknown" }));
    return "retry";
  }

  await deps.receipts.complete(job.providerMessageId);
  return "done";
}

/**
 * Sends a deterministic reply at most once per job. The action row is written before the provider call.
 * If a prior attempt left the row 'executing' (crash mid-send), the outcome is recorded as uncertain and
 * the reply is not resent.
 */
async function replyOnce(job: InboundJob, text: string, deps: ConsumerDeps, nowIso: string): Promise<ActionResult | null> {
  const actionId = await actionIdFor(job.providerMessageId, 0, "reply");
  const begun = await deps.actions.begin(actionId, job.providerMessageId, "reply", nowIso);
  if (!begun.started) {
    if (begun.status === "executing") {
      await deps.actions.finish(actionId, "uncertain", undefined, "prior attempt outcome unknown; not resent", nowIso);
    }
    return null;
  }
  const result = await deps.messenger.send(deps.ownerPhone, text, actionId);
  await deps.actions.finish(actionId, result.status, result.providerId, result.detail, nowIso);
  return result;
}
