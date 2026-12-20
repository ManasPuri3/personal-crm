/**
 * Self-contained in-memory mocks for the Personal CRM contracts.
 * No network, no keys, no model. Each mock records what it was asked to do so scenarios
 * can assert on side effects (messages sent, notes written, events created, model calls made).
 *
 * Fault injection: FaultPlan.inject("<op>", "fail" | "uncertain") makes the next call to that
 * operation fail cleanly or succeed-on-the-wire-but-report-uncertain.
 */
import {
  Config as ConfigSchema,
  type ActionResult,
  type Budget,
  type CalendarConnector,
  type CalendarEventInput,
  type Candidate,
  type Config as AppConfig,
  type CrmConnector,
  type Extractor,
  type InboundMessage,
  type Intent,
  type LocalCommand,
  type Messenger,
  type PendingAction,
} from "../src/contracts";
import { OWNER_SENDER, SEED_PEOPLE, START_ISO, TIME_ZONE, EXTRACTIONS, type Extraction, type SeedPerson } from "./synthetic";

export type Fault = "fail" | "uncertain";

export class FaultPlan {
  private readonly queue = new Map<string, Fault[]>();

  inject(op: string, ...faults: Fault[]): void {
    this.queue.set(op, [...(this.queue.get(op) ?? []), ...faults]);
  }

  next(op: string): Fault | null {
    const list = this.queue.get(op);
    if (!list || list.length === 0) return null;
    return list.shift() ?? null;
  }
}

const norm = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, " ");
const firstToken = (s: string): string => norm(s).split(" ")[0] ?? "";
const linkFor = (id: string): string => `https://calendar.example.test/event/${encodeURIComponent(id)}`;

// ---------- Messenger ----------

export interface SentMessage {
  to: string;
  text: string;
  idempotencyKey: string;
}

/** Models a provider that honors idempotency keys: a repeated key returns the first answer and sends nothing new. */
export class MockMessenger implements Messenger {
  readonly sent: SentMessage[] = [];
  private readonly answers = new Map<string, ActionResult>();

  constructor(private readonly faults: FaultPlan) {}

  async send(to: string, text: string, idempotencyKey: string): Promise<ActionResult> {
    const prior = this.answers.get(idempotencyKey);
    if (prior) return prior;
    const fault = this.faults.next("messenger.send");
    if (fault === "fail") {
      // Rejected before delivery: nothing sent, nothing cached, so a later retry may proceed.
      return { actionId: idempotencyKey, kind: "reply", status: "failed", detail: "mock: send rejected before delivery" };
    }
    this.sent.push({ to, text, idempotencyKey });
    const result: ActionResult =
      fault === "uncertain"
        ? { actionId: idempotencyKey, kind: "reply", status: "uncertain", detail: "mock: no response after send" }
        : { actionId: idempotencyKey, kind: "reply", status: "succeeded", providerId: `msg_${this.sent.length}`, detail: "mock: delivered" };
    this.answers.set(idempotencyKey, result);
    return result;
  }
}

// ---------- CRM (Attio people, notes; Airtable follow-ups) ----------

export interface NoteRow {
  noteId: string;
  personId: string;
  actionId: string;
  dateIso: string;
  text: string;
}

export interface TaskRow {
  taskId: string;
  actionKey: string;
  attioId: string;
  task: string;
  dueDate?: string;
}

type FindResult = Awaited<ReturnType<CrmConnector["findPerson"]>>;
const toCandidate = (p: SeedPerson): Candidate => ({ id: p.id, name: p.name, context: p.context });

/**
 * Attio notes have no idempotency key, so every appendNote call writes a new row. A blind retry
 * is therefore visible as a duplicate in `notes`. Name matching is conservative: a first-name-only
 * query never auto-matches; it returns every candidate sharing that first name.
 */
export class MockCrm implements CrmConnector {
  readonly people: SeedPerson[];
  readonly notes: NoteRow[] = [];
  readonly tasks: TaskRow[] = [];
  readonly calls = { findPerson: 0, createPerson: 0, appendNote: 0, upsertFollowUp: 0 };
  private seq = 100;

  constructor(private readonly faults: FaultPlan, seed: SeedPerson[] = SEED_PEOPLE) {
    this.people = seed.map((p) => ({ ...p }));
  }

  async findPerson(q: { attioId?: string; email?: string; name: string; context?: string }): Promise<FindResult> {
    this.calls.findPerson += 1;
    if (q.attioId) {
      const hit = this.people.find((p) => p.id === q.attioId);
      return hit ? { kind: "match", person: toCandidate(hit) } : { kind: "none" };
    }
    if (q.email) {
      const hit = this.people.find((p) => p.email !== undefined && norm(p.email) === norm(q.email ?? ""));
      if (hit) return { kind: "match", person: toCandidate(hit) };
    }
    const full = norm(q.name);
    if (full.includes(" ")) {
      const exact = this.people.filter((p) => norm(p.name) === full);
      if (exact.length === 1 && exact[0]) return { kind: "match", person: toCandidate(exact[0]) };
      if (exact.length > 1) return { kind: "ambiguous", candidates: exact.map(toCandidate) };
      return { kind: "none" };
    }
    const hits = this.people.filter((p) => firstToken(p.name) === full);
    if (hits.length === 0) return { kind: "none" };
    return { kind: "ambiguous", candidates: hits.map(toCandidate) };
  }

  async createPerson(p: { name: string; email?: string }): Promise<Candidate> {
    this.calls.createPerson += 1;
    const row: SeedPerson = { id: `att_p_${++this.seq}`, name: p.name, email: p.email };
    this.people.push(row);
    return toCandidate(row);
  }

  async appendNote(personId: string, note: { actionId: string; dateIso: string; text: string }): Promise<ActionResult> {
    this.calls.appendNote += 1;
    const base = { actionId: note.actionId, kind: "attio_note" };
    if (!this.people.some((p) => p.id === personId)) {
      return { ...base, status: "failed", detail: "mock: unknown person" };
    }
    const fault = this.faults.next("crm.appendNote");
    if (fault === "fail") return { ...base, status: "failed", detail: "mock: note rejected, nothing written" };
    const noteId = `att_note_${++this.seq}`;
    this.notes.push({ noteId, personId, actionId: note.actionId, dateIso: note.dateIso, text: note.text });
    if (fault === "uncertain") return { ...base, status: "uncertain", detail: "mock: timed out after write" };
    return { ...base, status: "succeeded", providerId: noteId, detail: "mock: note saved" };
  }

  async upsertFollowUp(f: { actionKey: string; attioId: string; task: string; dueDate?: string }): Promise<ActionResult> {
    this.calls.upsertFollowUp += 1;
    const base = { actionId: f.actionKey, kind: "airtable_upsert" };
    const fault = this.faults.next("crm.upsertFollowUp");
    if (fault === "fail") return { ...base, status: "failed", detail: "mock: upsert rejected, nothing written" };
    let row = this.tasks.find((t) => t.actionKey === f.actionKey);
    if (row) {
      row.task = f.task;
      row.attioId = f.attioId;
      row.dueDate = f.dueDate;
    } else {
      row = { taskId: `air_rec_${++this.seq}`, actionKey: f.actionKey, attioId: f.attioId, task: f.task, dueDate: f.dueDate };
      this.tasks.push(row);
    }
    if (fault === "uncertain") return { ...base, status: "uncertain", detail: "mock: timed out after write" };
    return { ...base, status: "succeeded", providerId: row.taskId, detail: "mock: follow-up saved" };
  }
}

// ---------- Calendar ----------

/** Models Google Calendar: create is idempotent on a caller-supplied eventId; update edits that same event. */
export class MockCalendar implements CalendarConnector {
  readonly events = new Map<string, CalendarEventInput>();
  readonly createCalls: CalendarEventInput[] = [];
  readonly updateCalls: { eventId: string; patch: Partial<CalendarEventInput> }[] = [];

  constructor(private readonly faults: FaultPlan) {}

  async create(e: CalendarEventInput): Promise<ActionResult> {
    this.createCalls.push({ ...e });
    const base = { actionId: e.eventId, kind: "calendar_create" };
    const existing = this.events.get(e.eventId);
    if (existing) {
      return { ...base, status: "succeeded", providerId: e.eventId, link: linkFor(e.eventId), detail: "mock: event already exists for this eventId" };
    }
    const fault = this.faults.next("calendar.create");
    if (fault === "fail") return { ...base, status: "failed", detail: "mock: create rejected, nothing written" };
    this.events.set(e.eventId, { ...e });
    if (fault === "uncertain") return { ...base, status: "uncertain", detail: "mock: timed out after write" };
    return { ...base, status: "succeeded", providerId: e.eventId, link: linkFor(e.eventId), detail: "mock: event created" };
  }

  async update(eventId: string, patch: Partial<CalendarEventInput>): Promise<ActionResult> {
    this.updateCalls.push({ eventId, patch: { ...patch } });
    const base = { actionId: `update:${eventId}`, kind: "calendar_update" };
    const current = this.events.get(eventId);
    if (!current) return { ...base, status: "failed", detail: "mock: event not found" };
    const fault = this.faults.next("calendar.update");
    if (fault === "fail") return { ...base, status: "failed", detail: "mock: update rejected, event unchanged" };
    const next: CalendarEventInput = { ...current, ...patch, eventId };
    this.events.set(eventId, next);
    if (fault === "uncertain") return { ...base, status: "uncertain", detail: "mock: timed out after write" };
    return { ...base, status: "succeeded", providerId: eventId, link: linkFor(eventId), detail: "mock: event updated" };
  }
}

// ---------- Extractor (stands in for the model; every call here is a "model call") ----------

export interface ModelCallRecord {
  providerMessageId: string;
  text: string;
  hadPendingHint: boolean;
}

export class ScriptedExtractor implements Extractor {
  readonly calls: ModelCallRecord[] = [];

  constructor(private readonly script: ReadonlyMap<string, Extraction>) {}

  async extract(msg: InboundMessage, pendingHint?: unknown): Promise<Intent | LocalCommand> {
    this.calls.push({ providerMessageId: msg.providerMessageId, text: msg.text, hadPendingHint: pendingHint !== undefined });
    const scripted = this.script.get(msg.text);
    if (scripted instanceof Error) throw scripted;
    if (scripted) return scripted;
    return { type: "clarify", question: "Mock extractor has no script for this message." };
  }
}

// ---------- Budget ----------

export interface BudgetCaps {
  callsPerDay: number;
  tokensPerMonth: number;
  lifetimeTokens: number;
}

export interface BudgetSnapshot {
  reserveRequests: number;
  acceptedCalls: number;
  refusedCalls: number;
  monthTokens: number;
  lifetimeTokens: number;
}

/**
 * Atomic in one JS turn: the check and the increment happen with no await in between.
 * Single "day" and "month" in the mock; the real counters are period-keyed in D1.
 * Usage-unknown (record(null)) keeps the reserved amount, as the contract requires.
 */
export class MockBudget implements Budget {
  readonly recorded: (number | null)[] = [];
  private reserveRequests = 0;
  private accepted = 0;
  private monthUsed = 0;
  private lifetimeUsed = 0;
  private readonly open: number[] = [];

  constructor(private readonly caps: BudgetCaps) {}

  async reserve(tokens: number): Promise<boolean> {
    this.reserveRequests += 1;
    const allowed =
      this.accepted < this.caps.callsPerDay &&
      this.monthUsed + tokens <= this.caps.tokensPerMonth &&
      this.lifetimeUsed + tokens <= this.caps.lifetimeTokens;
    if (!allowed) return false;
    this.accepted += 1;
    this.monthUsed += tokens;
    this.lifetimeUsed += tokens;
    this.open.push(tokens);
    return true;
  }

  async record(actualTokens: number | null): Promise<void> {
    this.recorded.push(actualTokens);
    const held = this.open.shift() ?? 0;
    if (actualTokens === null) return;
    const delta = actualTokens - held;
    this.monthUsed += delta;
    this.lifetimeUsed += delta;
  }

  snapshot(): BudgetSnapshot {
    return {
      reserveRequests: this.reserveRequests,
      acceptedCalls: this.accepted,
      refusedCalls: this.reserveRequests - this.accepted,
      monthTokens: this.monthUsed,
      lifetimeTokens: this.lifetimeUsed,
    };
  }
}

// ---------- Store (mirrors the D1 tables in migrations/0001_init.sql) ----------

export interface ReceiptRow {
  providerMessageId: string;
  receivedAtIso: string;
  status: "claimed" | "done";
  leaseOwner: string;
}

export interface ActionRow {
  actionId: string;
  jobId: string;
  kind: string;
  status: string;
  providerId?: string;
  detail?: string;
}

export interface EventRow {
  eventId: string;
  title: string;
  startIso: string;
  endIso?: string;
  link?: string;
}

export class MemoryStore {
  readonly receiptRows = new Map<string, ReceiptRow>();
  readonly actionRows = new Map<string, ActionRow>();
  readonly eventRows: EventRow[] = [];
  readonly pendingRows = new Map<string, PendingAction>();

  readonly receipts = {
    claim: async (providerMessageId: string, receivedAtIso: string, leaseOwner: string): Promise<"claimed" | "duplicate"> => {
      if (this.receiptRows.has(providerMessageId)) return "duplicate";
      this.receiptRows.set(providerMessageId, { providerMessageId, receivedAtIso, status: "claimed", leaseOwner });
      return "claimed";
    },
    markDone: async (providerMessageId: string): Promise<void> => {
      const row = this.receiptRows.get(providerMessageId);
      if (row) row.status = "done";
    },
  };

  readonly pending = {
    get: async (sender: string): Promise<PendingAction | null> => this.pendingRows.get(sender) ?? null,
    put: async (p: PendingAction): Promise<void> => {
      this.pendingRows.set(p.sender, p);
    },
    delete: async (sender: string): Promise<void> => {
      this.pendingRows.delete(sender);
    },
  };

  readonly actions = {
    begin: async (a: { actionId: string; jobId: string; kind: string }): Promise<{ state: "new" } | { state: "exists"; row: ActionRow }> => {
      const existing = this.actionRows.get(a.actionId);
      if (existing) return { state: "exists", row: existing };
      this.actionRows.set(a.actionId, { actionId: a.actionId, jobId: a.jobId, kind: a.kind, status: "planned" });
      return { state: "new" };
    },
    finish: async (actionId: string, r: ActionResult): Promise<void> => {
      const row = this.actionRows.get(actionId);
      if (!row) return;
      row.status = r.status;
      row.providerId = r.providerId;
      row.detail = r.detail;
    },
    get: async (actionId: string): Promise<ActionRow | null> => this.actionRows.get(actionId) ?? null,
  };

  readonly events = {
    remember: async (e: EventRow): Promise<void> => {
      const i = this.eventRows.findIndex((r) => r.eventId === e.eventId);
      if (i >= 0) this.eventRows[i] = { ...e };
      else this.eventRows.push({ ...e });
    },
    list: async (): Promise<EventRow[]> => this.eventRows.map((e) => ({ ...e })),
  };
}

// ---------- Clock ----------

export class MockClock {
  private ms: number;

  constructor(startIso: string) {
    this.ms = Date.parse(startIso);
  }

  nowIso(): string {
    return new Date(this.ms).toISOString();
  }

  advance(ms: number): void {
    this.ms += ms;
  }
}

// ---------- World ----------

export interface World {
  ownerSender: string;
  config: AppConfig;
  clock: MockClock;
  newId: () => string;
  faults: FaultPlan;
  messenger: MockMessenger;
  crm: MockCrm;
  calendar: MockCalendar;
  extractor: ScriptedExtractor;
  budget: MockBudget;
  store: MemoryStore;
}

export interface WorldOptions {
  /** Overrides on top of a model-enabled default (aiEnabled true, 50k lifetime tokens). */
  config?: Partial<AppConfig>;
  extractions?: ReadonlyMap<string, Extraction>;
  people?: SeedPerson[];
}

export function buildWorld(opts: WorldOptions = {}): World {
  const config = ConfigSchema.parse({
    timeZone: TIME_ZONE,
    aiEnabled: true,
    modelTokensLifetime: 50000,
    ...opts.config,
  });
  const faults = new FaultPlan();
  let seq = 0;
  return {
    ownerSender: OWNER_SENDER,
    config,
    clock: new MockClock(START_ISO),
    newId: () => `job_${String(++seq).padStart(4, "0")}`,
    faults,
    messenger: new MockMessenger(faults),
    crm: new MockCrm(faults, opts.people),
    calendar: new MockCalendar(faults),
    extractor: new ScriptedExtractor(opts.extractions ?? EXTRACTIONS),
    budget: new MockBudget({
      callsPerDay: config.modelCallsPerDay,
      tokensPerMonth: config.modelTokensPerMonth,
      lifetimeTokens: config.modelTokensLifetime,
    }),
    store: new MemoryStore(),
  };
}

let inboundSeq = 0;

/** Builds a synthetic inbound message. Pass the same providerMessageId to simulate a replay. */
export function inbound(
  w: World,
  text: string,
  opts: { sender?: string; providerMessageId?: string; atIso?: string } = {},
): InboundMessage {
  inboundSeq += 1;
  return {
    providerMessageId: opts.providerMessageId ?? `pm_${String(inboundSeq).padStart(4, "0")}`,
    sender: opts.sender ?? w.ownerSender,
    receivedAtIso: opts.atIso ?? w.clock.nowIso(),
    text,
  };
}
