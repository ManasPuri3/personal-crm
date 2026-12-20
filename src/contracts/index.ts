import { z } from "zod";

/** Normalized inbound message, independent of provider. */
export const InboundMessage = z.object({
  providerMessageId: z.string().min(1),
  sender: z.string().min(1),
  receivedAtIso: z.string().datetime({ offset: true }),
  text: z.string().max(1500),
});
export type InboundMessage = z.infer<typeof InboundMessage>;

/** Extracted intents. A model (or typed command parser) only fills these; code decides execution. */
export const NoteIntent = z.object({
  type: z.literal("note"),
  personName: z.string().min(1),
  email: z.string().email().optional(),
  attioId: z.string().optional(),
  context: z.string().optional(),
  noteText: z.string().min(1),
  followUp: z.object({ task: z.string().min(1), dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).optional(),
});
export const EventIntent = z.object({
  type: z.literal("event"),
  title: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  durationMinutes: z.number().int().positive().optional(),
  location: z.string().optional(),
  kind: z.enum(["call", "dinner", "other"]).default("other"),
});
export const RescheduleIntent = z.object({
  type: z.literal("reschedule"),
  eventHint: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
});
export const ClarifyIntent = z.object({ type: z.literal("clarify"), question: z.string() });
export const Intent = z.discriminatedUnion("type", [NoteIntent, EventIntent, RescheduleIntent, ClarifyIntent]);
export type Intent = z.infer<typeof Intent>;

/** Local (zero-model) commands. */
export type LocalCommand =
  | { type: "ping" } | { type: "yes" } | { type: "cancel" }
  | { type: "choose"; index: number } | { type: "typed"; intent: Intent };

/** Pending confirmation: one active per sender, expires in 24h, versioned. */
export type PendingKind = "confirm_event" | "choose_candidate" | "need_field";
export interface PendingAction {
  sender: string; kind: PendingKind; payload: unknown;
  version: number; createdAtIso: string; expiresAtIso: string;
}

/** Action results: never claim success that is not confirmed. */
export type ActionStatus = "succeeded" | "failed" | "uncertain";
export interface ActionResult {
  actionId: string; kind: string; status: ActionStatus;
  providerId?: string; link?: string; detail: string;
}

/** Connector interfaces (workers implement; lead wires). All take injected fetch for mocking. */
export interface Candidate { id: string; name: string; context?: string }
export interface CrmConnector {
  findPerson(q: { attioId?: string; email?: string; name: string; context?: string }): Promise<
    | { kind: "match"; person: Candidate }
    | { kind: "ambiguous"; candidates: Candidate[] }
    | { kind: "none" }>;
  createPerson(p: { name: string; email?: string }): Promise<Candidate>;
  appendNote(personId: string, note: { actionId: string; dateIso: string; text: string }): Promise<ActionResult>;
  upsertFollowUp(f: { actionKey: string; attioId: string; task: string; dueDate?: string }): Promise<ActionResult>;
}
export interface CalendarEventInput {
  eventId: string; title: string; startIso: string; endIso: string; timeZone: string; location?: string;
}
export interface CalendarConnector {
  create(e: CalendarEventInput): Promise<ActionResult>;
  update(eventId: string, e: Partial<CalendarEventInput>): Promise<ActionResult>;
}
export interface Messenger { send(to: string, text: string, idempotencyKey: string): Promise<ActionResult> }
export interface Budget {
  reserve(tokens: number): Promise<boolean>; // atomic; false => caps hit
  record(actualTokens: number | null): Promise<void>; // null => unknown, keep reservation
}
export interface Extractor { extract(msg: InboundMessage, pendingHint?: unknown): Promise<Intent | LocalCommand> }

export const Config = z.object({
  timeZone: z.string().default("America/Los_Angeles"),
  callMinutes: z.number().default(30),
  dinnerMinutes: z.number().default(90),
  otherMinutes: z.number().default(60),
  aiEnabled: z.boolean().default(false),
  openaiModel: z.string().min(1).default("gpt-6-luna"),
  modelCallsPerDay: z.number().default(10),
  modelTokensPerMonth: z.number().default(20000),
  modelTokensLifetime: z.number().default(0),
  airtableMonthlyCap: z.number().default(800),
});
export type Config = z.infer<typeof Config>;
