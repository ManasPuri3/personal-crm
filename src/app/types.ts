import type {
  ActionResult, Budget, CalendarConnector, Config, CrmConnector, Extractor, InboundMessage, Messenger, PendingAction,
} from "../contracts";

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
  /** Kept so a reschedule can preserve the original duration. */
  endIso?: string;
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
