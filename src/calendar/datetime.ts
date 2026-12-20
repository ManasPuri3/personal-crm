import { DateTime } from "luxon";

/**
 * Date and time resolution for calendar requests.
 *
 * Relative dates ("tomorrow", "Friday") resolve against the calendar date of the
 * inbound message timestamp in the configured IANA zone. Anything with more than
 * one plausible reading returns "ambiguous" with the candidates, and anything
 * missing returns "needs_time" or "unknown". Nothing is guessed.
 */

export interface TimeContext {
  /** Inbound message timestamp, ISO 8601 with offset. */
  receivedAtIso: string;
  /** IANA zone, e.g. America/Los_Angeles. */
  timeZone: string;
}

export type DateResolution =
  | { kind: "resolved"; isoDate: string }
  | { kind: "ambiguous"; candidates: string[]; reason: string }
  | { kind: "unknown"; reason: string };

export type TimeResolution =
  | { kind: "resolved"; time: string }
  | { kind: "ambiguous"; candidates: string[]; reason: string }
  | { kind: "zone_named"; reason: string }
  | { kind: "needs_time" }
  | { kind: "unknown"; reason: string };

export interface WallTimeOption {
  startIso: string;
  offsetMinutes: number;
  offsetName: string;
}

/**
 * Result of mapping a local wall-clock time onto the zone.
 * "gap": the time does not exist (spring-forward). "overlap": it happens twice (fall-back).
 */
export type WallTimeResolution =
  | { kind: "ok"; option: WallTimeOption }
  | { kind: "gap" }
  | { kind: "overlap"; options: WallTimeOption[] };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_TOKEN = /^(\d{1,2})(?::(\d{2}))?(?:\s?(am|pm|a|p))?$/;
const ZONE_WORDS =
  /\b(utc|gmt|et|ct|mt|pt|est|edt|cst|cdt|mst|mdt|pst|pdt|eastern|central|mountain|pacific)\b/;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const WEEKDAYS: Record<string, number> = {
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
  sunday: 7, sun: 7,
};

function normalizeText(input: string): string {
  return input.trim().toLowerCase().replace(/\s+/g, " ").replace(/[.,!?]+$/, "");
}

/** Calendar date (start of day) of the message, in the configured zone. */
function messageDay(ctx: TimeContext): DateTime {
  const dt = DateTime.fromISO(ctx.receivedAtIso, { zone: ctx.timeZone });
  if (!dt.isValid) throw new Error("invalid receivedAtIso or time zone");
  return dt.startOf("day");
}

export function isValidTimeZone(timeZone: string): boolean {
  return DateTime.now().setZone(timeZone).isValid;
}

/** Resolve "today", "tomorrow", weekday names, or an exact YYYY-MM-DD date. */
export function resolveDate(input: string, ctx: TimeContext): DateResolution {
  const text = normalizeText(input).replace(/^on /, "");
  if (text.length === 0) return { kind: "unknown", reason: "no date given" };

  if (ISO_DATE.test(text)) {
    const parsed = DateTime.fromISO(text, { zone: "UTC" });
    if (parsed.isValid && parsed.toISODate() === text) return { kind: "resolved", isoDate: text };
    return { kind: "unknown", reason: "not a real calendar date" };
  }

  const today = messageDay(ctx);
  if (text === "today" || text === "tonight") {
    return { kind: "resolved", isoDate: today.toISODate()! };
  }
  if (text === "tomorrow") {
    return { kind: "resolved", isoDate: today.plus({ days: 1 }).toISODate()! };
  }

  const match = /^(this |next )?([a-z]+)$/.exec(text);
  const weekday = match ? WEEKDAYS[match[2]!] : undefined;
  if (match && weekday !== undefined) {
    const prefix = (match[1] ?? "").trim();
    const daysAhead = (weekday - today.weekday + 7) % 7; // 0 when the weekday is today
    if (prefix === "next") {
      const first = daysAhead === 0 ? 7 : daysAhead;
      return {
        kind: "ambiguous",
        candidates: [first, first + 7].map((d) => today.plus({ days: d }).toISODate()!),
        reason: "'next' could mean either of these weeks",
      };
    }
    if (daysAhead === 0) {
      return {
        kind: "ambiguous",
        candidates: [0, 7].map((d) => today.plus({ days: d }).toISODate()!),
        reason: "that weekday is today",
      };
    }
    return { kind: "resolved", isoDate: today.plus({ days: daysAhead }).toISODate()! };
  }

  return { kind: "unknown", reason: "unrecognized date" };
}

function clock24(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** Resolve "7 pm", "7:30pm", "19:00", "07:30", "noon". Bare hours 1-12 are ambiguous. */
export function resolveTime(input: string | undefined): TimeResolution {
  const raw = normalizeText(input ?? "").replace(/\./g, "").replace(/^(at|around) /, "");
  if (raw.length === 0) return { kind: "needs_time" };
  if (raw === "noon" || raw === "12 noon") return { kind: "resolved", time: "12:00" };
  if (ZONE_WORDS.test(raw)) {
    return { kind: "zone_named", reason: "a time zone was named in the message" };
  }

  const match = TIME_TOKEN.exec(raw);
  if (!match) return { kind: "unknown", reason: "unrecognized time" };
  const hour = Number(match[1]);
  const hasMinutes = match[2] !== undefined;
  const minute = hasMinutes ? Number(match[2]) : 0;
  const suffix = match[3];
  if (minute > 59) return { kind: "unknown", reason: "minutes out of range" };

  if (suffix) {
    if (hour < 1 || hour > 12) return { kind: "unknown", reason: "hour out of range for am/pm" };
    const hour24 = suffix.startsWith("a") ? (hour === 12 ? 0 : hour) : hour === 12 ? 12 : hour + 12;
    return { kind: "resolved", time: clock24(hour24, minute) };
  }

  // Zero-padded or 13-23 are unambiguous 24-hour clock values.
  if (hour > 23) return { kind: "unknown", reason: "hour out of range" };
  if ((hasMinutes && match[1]!.length === 2) || hour === 0 || hour >= 13) {
    return { kind: "resolved", time: clock24(hour, minute) };
  }
  return {
    kind: "ambiguous",
    candidates: [clock24(hour === 12 ? 0 : hour, minute), clock24(hour === 12 ? 12 : hour + 12, minute)],
    reason: "am or pm",
  };
}

function offsetMinutesAt(epochMs: number, timeZone: string): number {
  const dt = DateTime.fromMillis(epochMs, { zone: timeZone });
  if (!dt.isValid) throw new Error("invalid time zone");
  return dt.offset;
}

/**
 * Map a local wall-clock time on an ISO date to real instants in the zone.
 * Luxon silently shifts gap times and picks one side of an overlap, so this checks
 * every zone offset that is in effect within two days of the wall time.
 */
export function resolveWallTime(isoDate: string, time: string, timeZone: string): WallTimeResolution {
  const [year, month, day] = isoDate.split("-").map(Number) as [number, number, number];
  const [hour, minute] = time.split(":").map(Number) as [number, number];
  const wallMs = Date.UTC(year, month - 1, day, hour, minute);

  const offsets = new Set<number>();
  for (let t = wallMs - 2 * DAY; t <= wallMs + 2 * DAY; t += 30 * MINUTE) {
    offsets.add(offsetMinutesAt(t, timeZone));
  }

  const instants = new Set<number>();
  for (const offset of offsets) {
    const utcMs = wallMs - offset * MINUTE;
    if (offsetMinutesAt(utcMs, timeZone) === offset) instants.add(utcMs);
  }

  const toOption = (utcMs: number): WallTimeOption => {
    const dt = DateTime.fromMillis(utcMs, { zone: timeZone });
    return {
      startIso: dt.toISO({ suppressMilliseconds: true })!,
      offsetMinutes: dt.offset,
      offsetName: dt.offsetNameShort ?? "",
    };
  };

  const sorted = [...instants].sort((a, b) => a - b);
  if (sorted.length === 0) return { kind: "gap" };
  if (sorted.length === 1) return { kind: "ok", option: toOption(sorted[0]!) };
  return { kind: "overlap", options: sorted.map(toOption) };
}
