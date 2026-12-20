/**
 * Thin entry-point contract for scenario tests.
 *
 * The lead implements `handleInbound` in src/app (exported from src/app/index.ts). It takes the
 * injected dependencies and one normalized inbound message, performs all work (local commands,
 * optional single model call, connector writes, replies via messenger), and resolves when the
 * message is finished. Scenarios observe only side effects on the mocks, so the internals are free.
 *
 * Until that module exists, `loadHandleInbound()` returns null and every scenario that needs it is
 * registered as skipped with a visible TODO. The mock self-tests (mocks.test.ts) always run.
 */
import type {
  ActionResult,
  Budget,
  CalendarConnector,
  Config,
  CrmConnector,
  Extractor,
  InboundMessage,
  Messenger,
  PendingAction,
} from "../../src/contracts";
import type { World } from "../../demo/mocks";

export interface ActionRecord {
  actionId: string;
  jobId: string;
  kind: string;
  status: string;
  providerId?: string;
  detail?: string;
}

export interface EventRecord {
  eventId: string;
  title: string;
  startIso: string;
  link?: string;
}

/** Persistence the app needs. Mirrors the D1 tables (receipts, pending, actions, events). */
export interface AppStore {
  receipts: {
    claim(providerMessageId: string, receivedAtIso: string, leaseOwner: string): Promise<"claimed" | "duplicate">;
    markDone(providerMessageId: string): Promise<void>;
  };
  pending: {
    get(sender: string): Promise<PendingAction | null>;
    put(p: PendingAction): Promise<void>;
    delete(sender: string): Promise<void>;
  };
  actions: {
    begin(a: { actionId: string; jobId: string; kind: string }): Promise<{ state: "new" } | { state: "exists"; row: ActionRecord }>;
    finish(actionId: string, result: ActionResult): Promise<void>;
    get(actionId: string): Promise<ActionRecord | null>;
  };
  events: {
    remember(e: EventRecord): Promise<void>;
    list(): Promise<EventRecord[]>;
  };
}

export interface AppDeps {
  messenger: Messenger;
  crm: CrmConnector;
  calendar: CalendarConnector;
  extractor: Extractor;
  budget: Budget;
  store: AppStore;
  config: Config;
  /** The only sender allowed to trigger work. */
  ownerSender: string;
  clock: { nowIso(): string };
  newId(): string;
}

export interface HandleOutcome {
  outcome: "processed" | "duplicate" | "ignored" | "rejected";
}

export type HandleInbound = (deps: AppDeps, msg: InboundMessage) => Promise<HandleOutcome>;

/** Module path the lead must export `handleInbound` from. Typed as string so tsc does not require it to exist. */
export const APP_ENTRY: string = "../../src/app/index";

export async function loadHandleInbound(): Promise<HandleInbound | null> {
  try {
    const mod = (await import(/* @vite-ignore */ APP_ENTRY)) as { handleInbound?: unknown };
    return typeof mod.handleInbound === "function" ? (mod.handleInbound as HandleInbound) : null;
  } catch {
    return null;
  }
}

export const notWired: HandleInbound = async () => {
  throw new Error("TODO: src/app handleInbound is not wired on this branch");
};

/** Views a mock world as the app's dependency bag. The compile-time check here catches contract drift. */
export function deps(w: World): AppDeps {
  return w;
}

export function sentTexts(w: World): string[] {
  return w.messenger.sent.map((m) => m.text);
}
