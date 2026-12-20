import { Intent, type LocalCommand } from "../contracts";
import { FALLBACK_HELP_LINE } from "./fallback";
import { isValidHm, isValidYmd } from "./dates";

/**
 * Zero-model command parser. Returns a LocalCommand for recognized input,
 * or null for free text that must go to the extractor.
 *
 * Malformed typed commands (a leading "event" or "note" plus a "|") do NOT fall
 * through to the model. They return a deterministic clarify so no model call is made.
 *
 * Number choices are 1-based, matching the numbered list the user was shown.
 */
export function parseLocalCommand(raw: string): LocalCommand | null {
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text) return null;
  const lower = text.toLowerCase();

  if (lower === "ping") return { type: "ping" };
  if (lower === "yes" || lower === "y") return { type: "yes" };
  if (lower === "cancel") return { type: "cancel" };
  if (/^[1-9]\d?$/.test(text)) return { type: "choose", index: Number(text) };

  const typed = /^(event|note)\s+(.*)$/i.exec(text);
  if (typed && text.includes("|")) {
    const kind = (typed[1] ?? "").toLowerCase();
    const body = typed[2] ?? "";
    return kind === "event" ? parseTypedEvent(body) : parseTypedNote(body);
  }
  return null;
}

function bad(reason: string): LocalCommand {
  return { type: "typed", intent: { type: "clarify", question: `${reason}. ${FALLBACK_HELP_LINE}` } };
}

function inferKind(title: string): "call" | "dinner" | "other" {
  if (/\bdinner\b/i.test(title)) return "dinner";
  if (/\bcall\b/i.test(title)) return "call";
  return "other";
}

/** event Title | YYYY-MM-DD | HH:MM | 90m | Location  (every field after Title is optional) */
function parseTypedEvent(body: string): LocalCommand {
  const parts = body.split("|").map((s) => s.trim());
  const title = parts[0] ?? "";
  if (!title) return bad("Event title is required");
  if (parts.length > 5) return bad("Too many fields for an event");
  const [, date = "", time = "", duration = "", location = ""] = parts;

  if (date && !isValidYmd(date)) return bad("Date must be YYYY-MM-DD");
  if (time && !isValidHm(time)) return bad("Time must be HH:MM (24-hour)");
  let durationMinutes: number | undefined;
  if (duration) {
    const m = /^(\d{1,4})\s?m$/i.exec(duration);
    if (!m) return bad("Duration must look like 90m");
    durationMinutes = Number(m[1]);
    if (durationMinutes < 1 || durationMinutes > 1440) return bad("Duration must be 1m to 1440m");
  }

  const parsed = Intent.safeParse({
    type: "event",
    title,
    date: date || undefined,
    time: time || undefined,
    durationMinutes,
    location: location || undefined,
    kind: inferKind(title),
  });
  if (!parsed.success) return bad("Could not read that event");
  return { type: "typed", intent: parsed.data };
}

const NOTE_KEYS = new Set(["follow-up", "due", "email", "context"]);

/** note Name | Note text | follow-up=Task | due=YYYY-MM-DD | email=... | context=... */
/* attio IDs are deliberately not accepted from typed text; the CRM connector resolves identity. */
function parseTypedNote(body: string): LocalCommand {
  const parts = body.split("|").map((s) => s.trim());
  const personName = parts[0] ?? "";
  if (!personName) return bad("Person name is required");

  const second = parts[1] ?? "";
  const secondIsKey = /^[a-z-]+\s*=/i.test(second) && NOTE_KEYS.has(second.split("=")[0]!.trim().toLowerCase());
  if (!second || secondIsKey) return bad("Note text is required after the name");

  const kv = new Map<string, string>();
  for (const part of parts.slice(2)) {
    const m = /^([a-z-]+)\s*=\s*(.*)$/i.exec(part);
    if (!m) return bad("Extra note fields must be key=value");
    const key = (m[1] ?? "").toLowerCase();
    const value = (m[2] ?? "").trim();
    if (!NOTE_KEYS.has(key)) return bad(`Unknown note field ${key}`);
    if (kv.has(key)) return bad(`Duplicate note field ${key}`);
    if (!value) return bad(`Field ${key} needs a value`);
    kv.set(key, value);
  }

  const due = kv.get("due");
  if (due !== undefined && !isValidYmd(due)) return bad("due must be YYYY-MM-DD");
  const task = kv.get("follow-up");
  if (due !== undefined && task === undefined) return bad("due needs a follow-up= task");

  const parsed = Intent.safeParse({
    type: "note",
    personName,
    noteText: second,
    email: kv.get("email"),
    context: kv.get("context"),
    followUp: task === undefined ? undefined : { task, dueDate: due },
  });
  if (!parsed.success) return bad("Could not read that note");
  return { type: "typed", intent: parsed.data };
}
