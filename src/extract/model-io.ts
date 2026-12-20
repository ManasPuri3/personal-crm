import { z } from "zod";
import { Intent, type InboundMessage } from "../contracts";
import { resolveDateText, resolveTimeText } from "./dates";
import { LIMITS } from "./config";

/** Model-facing instruction. Kept short on purpose: it is billed as input on every call. */
export const INSTRUCTION = [
  "Extract one personal-CRM intent from the user's message. Return JSON matching the schema only.",
  "type: note (someone met or an interaction to log), event (put something on the calendar),",
  "reschedule (move an existing event), or clarify (unclear; put a short question in question).",
  "Copy names and text as written. Put date and time phrases verbatim in dateText, timeText,",
  "followUpDueText (for example \"Friday\", \"7 pm\"); do not compute dates. Never invent people,",
  "emails, or times. Use null for anything not stated.",
  "If pending is present, the message may answer it: fill the missing fields and keep pending values.",
].join(" ");

/** Flat, strict JSON schema. Every property is required and nullable (OpenAI strict mode). */
export const MODEL_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "type", "personName", "email", "context", "noteText", "followUpTask", "followUpDueText",
    "title", "dateText", "timeText", "durationMinutes", "location", "kind", "eventHint", "question",
  ],
  properties: {
    type: { type: "string", enum: ["note", "event", "reschedule", "clarify"] },
    personName: { type: ["string", "null"] },
    email: { type: ["string", "null"] },
    context: { type: ["string", "null"] },
    noteText: { type: ["string", "null"] },
    followUpTask: { type: ["string", "null"] },
    followUpDueText: { type: ["string", "null"] },
    title: { type: ["string", "null"] },
    dateText: { type: ["string", "null"] },
    timeText: { type: ["string", "null"] },
    durationMinutes: { type: ["integer", "null"] },
    location: { type: ["string", "null"] },
    kind: { type: ["string", "null"], enum: ["call", "dinner", "other", null] },
    eventHint: { type: ["string", "null"] },
    question: { type: ["string", "null"] },
  },
} as const;

const str = z.string().max(500).nullable();
/** Strict validator for raw model output. Unknown keys are rejected. */
export const ModelOutput = z.object({
  type: z.enum(["note", "event", "reschedule", "clarify"]),
  personName: str,
  email: str,
  context: str,
  noteText: str,
  followUpTask: str,
  followUpDueText: str,
  title: str,
  dateText: str,
  timeText: str,
  durationMinutes: z.number().int().nullable(),
  location: str,
  kind: z.enum(["call", "dinner", "other"]).nullable(),
  eventHint: str,
  question: str,
}).strict();
export type ModelOutput = z.infer<typeof ModelOutput>;

/**
 * Pending-draft hint. Only these fields are ever sent to the model. Anything else in the
 * pending payload (IDs, keys, raw text) is dropped by this schema.
 */
export const PendingHint = z.object({
  kind: z.enum(["confirm_event", "choose_candidate", "need_field"]),
  draftType: z.enum(["note", "event", "reschedule"]).optional(),
  missing: z.array(z.string().max(40)).max(8).optional(),
  personName: z.string().max(80).optional(),
  title: z.string().max(120).optional(),
  date: z.string().max(10).optional(),
  time: z.string().max(5).optional(),
});
export type PendingHint = z.infer<typeof PendingHint>;

/**
 * Map validated model output into an Intent, resolving relative dates and times in code.
 * Returns null when the result does not satisfy the Intent schema.
 */
export function toIntent(out: ModelOutput, msg: Pick<InboundMessage, "receivedAtIso">, timeZone: string): Intent | null {
  const date = (t: string | null) => resolveDateText(t, msg.receivedAtIso, timeZone);
  const time = (t: string | null) => resolveTimeText(t);
  const pick = <T>(v: T | null): T | undefined => (v === null ? undefined : v);

  let candidate: unknown;
  switch (out.type) {
    case "clarify":
      candidate = { type: "clarify", question: out.question };
      break;
    case "note":
      candidate = {
        type: "note",
        personName: pick(out.personName),
        email: pick(out.email),
        context: pick(out.context),
        noteText: pick(out.noteText),
        followUp: out.followUpTask === null ? undefined : { task: out.followUpTask, dueDate: date(out.followUpDueText) },
      };
      break;
    case "event":
      candidate = {
        type: "event",
        title: pick(out.title),
        date: date(out.dateText),
        time: time(out.timeText),
        durationMinutes: pick(out.durationMinutes),
        location: pick(out.location),
        kind: pick(out.kind),
      };
      break;
    case "reschedule":
      candidate = {
        type: "reschedule",
        eventHint: pick(out.eventHint),
        date: date(out.dateText),
        time: time(out.timeText),
      };
      break;
  }
  const parsed = Intent.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** Build the single model request body. Only the message and sanitized pending hint go in. */
export function buildRequestBody(opts: {
  model: string;
  message: string;
  pending?: PendingHint;
}): Record<string, unknown> {
  return {
    model: opts.model,
    input: [
      { role: "system", content: INSTRUCTION },
      { role: "user", content: JSON.stringify(opts.pending ? { message: opts.message, pending: opts.pending } : { message: opts.message }) },
    ],
    reasoning: { effort: "none" },
    text: {
      format: { type: "json_schema", name: "crm_intent", strict: true, schema: MODEL_JSON_SCHEMA },
    },
    max_output_tokens: LIMITS.maxOutputTokens,
    store: false,
  };
}

/**
 * Conservative token estimate: serialized characters / 3, rounded up. JSON with quotes and
 * punctuation tokenizes densely, so this errs high. The real count comes from usage.
 */
export function estimateInputTokens(body: unknown): number {
  return Math.ceil(JSON.stringify(body).length / 3);
}

/** Preflight reservation: estimated input (prompt plus schema) plus the max output allowance. */
export function preflightReservation(body: unknown): number {
  return estimateInputTokens(body) + LIMITS.maxOutputTokens;
}
