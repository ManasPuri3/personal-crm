import type { ActionStatus, InboundMessage } from "../contracts";

/** Queue body: the contract message plus a flag recording whether the text was cut to the cap. */
export type InboundJob = InboundMessage & { truncated: boolean };

/** Producer side of the inbound queue. */
export interface JobQueue {
  send(job: InboundJob): Promise<void>;
}

/** Receipt persistence (table `receipts`). Bodies are cleared on completion. */
export interface ReceiptStore {
  /** INSERT OR IGNORE. True only for the first delivery of this provider message id. */
  insertIfNew(providerMessageId: string, receivedAtIso: string, body: string): Promise<boolean>;
  /** Removes a receipt that was inserted but could not be enqueued, so the provider retry is processed. */
  remove(providerMessageId: string): Promise<void>;
  /** Conditional lease claim. True only when this owner now holds the lease. */
  claim(providerMessageId: string, owner: string, nowIso: string, leaseUntilIso: string): Promise<boolean>;
  /** Releases a lease this owner holds, returning the receipt to 'queued'. */
  release(providerMessageId: string, owner: string): Promise<void>;
  /** Marks done and clears the stored body. */
  complete(providerMessageId: string): Promise<void>;
  status(providerMessageId: string): Promise<string | null>;
}

/** Action log (table `actions`). Each action is persisted before execution. */
export interface ActionLog {
  /**
   * Persists an 'executing' row before any provider call. Returns started=true when the caller may execute.
   * An existing 'failed' row (definitively not sent) may be re-claimed. Any other existing row is not started,
   * and its status is returned so the caller never resends an uncertain or successful action.
   */
  begin(
    actionId: string,
    jobId: string,
    kind: string,
    nowIso: string,
  ): Promise<{ started: true } | { started: false; status: ActionStatus | "executing" }>;
  finish(actionId: string, status: ActionStatus, providerId: string | undefined, detail: string, nowIso: string): Promise<void>;
}
