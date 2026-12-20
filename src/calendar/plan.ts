import { DateTime } from "luxon";
import type { CalendarEventInput } from "../contracts";
import {
  isValidTimeZone,
  resolveDate,
  resolveTime,
  resolveWallTime,
  type WallTimeOption,
} from "./datetime";

export type CalendarKind = "call" | "dinner" | "other";

export interface DurationDefaults {
  callMinutes: number;
  dinnerMinutes: number;
  otherMinutes: number;
}

export interface PlanInput {
  title: string;
  /** YYYY-MM-DD or a relative phrase such as "tomorrow" or "Friday". */
  date?: string;
  /** HH:mm or a phrase such as "7 pm". */
  time?: string;
  durationMinutes?: number;
  kind?: CalendarKind;
  location?: string;
  receivedAtIso: string;
  timeZone: string;
  defaults: DurationDefaults;
}

export type EventPlan =
  | {
      status: "ready";
      title: string;
      location?: string;
      kind: CalendarKind;
      timeZone: string;
      startIso: string;
      endIso: string;
      durationMinutes: number;
      durationSource: "explicit" | "default";
      preview: string;
    }
  | { status: "needs_date"; question: string }
  | { status: "needs_time"; question: string }
  | { status: "ambiguous"; question: string; reason: string }
  | { status: "invalid"; reason: string };

const MAX_DURATION_MINUTES = 24 * 60;

function dateLabel(dt: DateTime): string {
  return dt.setLocale("en-US").toFormat("cccc, LLLL d, yyyy");
}

function isoDateLabel(isoDate: string): string {
  return dateLabel(DateTime.fromISO(isoDate, { zone: "UTC" }));
}

function clockLabel(dt: DateTime): string {
  return dt.setLocale("en-US").toFormat("h:mm a");
}

/** Clock label for an HH:mm value, anchored to a fixed date so output never depends on the host clock. */
function hhmmLabel(hhmm: string): string {
  return clockLabel(DateTime.fromISO(`2000-01-01T${hhmm}`, { zone: "UTC" }));
}

function defaultMinutes(kind: CalendarKind, defaults: DurationDefaults): number {
  if (kind === "call") return defaults.callMinutes;
  if (kind === "dinner") return defaults.dinnerMinutes;
  return defaults.otherMinutes;
}

function cleanText(value: string | undefined): string | undefined {
  const cleaned = value?.replace(/\s+/g, " ").trim();
  return cleaned ? cleaned : undefined;
}

/**
 * Turn a title, date, time, and optional duration into an exact event plan.
 * Returns ready (with preview), or a question for the user. Never guesses.
 */
export function planEvent(input: PlanInput): EventPlan {
  const title = cleanText(input.title);
  if (!title) return { status: "invalid", reason: "event title is required" };
  if (!isValidTimeZone(input.timeZone)) return { status: "invalid", reason: "configured time zone is invalid" };
  const location = cleanText(input.location);
  const kind: CalendarKind = input.kind ?? "other";

  if (input.durationMinutes !== undefined) {
    const d = input.durationMinutes;
    if (!Number.isInteger(d) || d <= 0 || d > MAX_DURATION_MINUTES) {
      return { status: "invalid", reason: "duration must be a whole number of minutes between 1 and 1440" };
    }
  }

  const ctx = { receivedAtIso: input.receivedAtIso, timeZone: input.timeZone };

  if (!input.date || input.date.trim() === "") {
    return { status: "needs_date", question: "What day should I schedule it for?" };
  }
  const dateRes = resolveDate(input.date, ctx);
  if (dateRes.kind === "unknown") {
    return { status: "needs_date", question: "What day should I schedule it for? I could not read that date." };
  }
  if (dateRes.kind === "ambiguous") {
    const labels = dateRes.candidates.map(isoDateLabel);
    return {
      status: "ambiguous",
      reason: dateRes.reason,
      question: `Did you mean ${labels.join(" or ")}?`,
    };
  }
  const isoDate = dateRes.isoDate;
  const dayPhrase = `on ${isoDateLabel(isoDate)}`;

  const timeRes = resolveTime(input.time);
  if (timeRes.kind === "needs_time") {
    return { status: "needs_time", question: `What time ${dayPhrase}?` };
  }
  if (timeRes.kind === "unknown") {
    return { status: "needs_time", question: `I could not read that time. What time ${dayPhrase}?` };
  }
  if (timeRes.kind === "zone_named") {
    return {
      status: "ambiguous",
      reason: timeRes.reason,
      question: `Which time zone? I schedule in ${input.timeZone} unless you say otherwise.`,
    };
  }
  if (timeRes.kind === "ambiguous") {
    const labels = timeRes.candidates.map(hhmmLabel);
    return {
      status: "ambiguous",
      reason: timeRes.reason,
      question: `Did you mean ${labels.join(" or ")} ${dayPhrase}?`,
    };
  }

  const time = timeRes.time;
  const wall = resolveWallTime(isoDate, time, input.timeZone);
  const clockOf = (o: WallTimeOption) => clockLabel(DateTime.fromISO(o.startIso, { setZone: true }));
  if (wall.kind === "gap") {
    return {
      status: "needs_time",
      question: `${hhmmLabel(time)} does not exist ${dayPhrase} in ${input.timeZone} because clocks jump forward. What time should I use?`,
    };
  }
  if (wall.kind === "overlap") {
    const labels = wall.options.map((o) => `${clockOf(o)} ${o.offsetName}`);
    return {
      status: "ambiguous",
      reason: "local time occurs twice when clocks fall back",
      question: `${clockOf(wall.options[0]!)} happens twice ${dayPhrase} in ${input.timeZone}. Which one: ${labels.join(" or ")}?`,
    };
  }

  const start = DateTime.fromISO(wall.option.startIso, { setZone: true });
  const receivedAt = DateTime.fromISO(input.receivedAtIso, { setZone: true });
  if (!receivedAt.isValid) return { status: "invalid", reason: "invalid message timestamp" };
  if (start.toMillis() < receivedAt.toMillis()) {
    return { status: "invalid", reason: "that time has already passed; please choose a later time" };
  }

  const durationSource = input.durationMinutes !== undefined ? "explicit" : "default";
  const durationMinutes = input.durationMinutes ?? defaultMinutes(kind, input.defaults);
  // Adding minutes is exact elapsed time, so the end is correct across DST changes.
  const end = start.plus({ minutes: durationMinutes });
  const zoned = DateTime.fromMillis(start.toMillis(), { zone: input.timeZone });
  const zonedEnd = DateTime.fromMillis(end.toMillis(), { zone: input.timeZone });

  const endLabel = zonedEnd.hasSame(zoned, "day")
    ? clockLabel(zonedEnd)
    : `${clockLabel(zonedEnd)} on ${dateLabel(zonedEnd)}`;
  const durationLabel =
    durationSource === "explicit" ? "as you set it" : `default for ${kind === "other" ? "other events" : kind}`;

  const lines = [
    title,
    `When: ${dateLabel(zoned)}, ${clockLabel(zoned)} to ${endLabel}`,
    `Time zone: ${input.timeZone} (${zoned.offsetNameShort})`,
    `Duration: ${durationMinutes} min (${durationLabel})`,
  ];
  if (location) lines.push(`Location: ${location}`);

  return {
    status: "ready",
    title,
    location,
    kind,
    timeZone: input.timeZone,
    startIso: zoned.toISO({ suppressMilliseconds: true })!,
    endIso: zonedEnd.toISO({ suppressMilliseconds: true })!,
    durationMinutes,
    durationSource,
    preview: lines.join("\n"),
  };
}

/** Build the connector input from a ready plan and a stable event ID. */
export function toCalendarEventInput(plan: Extract<EventPlan, { status: "ready" }>, eventId: string): CalendarEventInput {
  return {
    eventId,
    title: plan.title,
    startIso: plan.startIso,
    endIso: plan.endIso,
    timeZone: plan.timeZone,
    ...(plan.location !== undefined ? { location: plan.location } : {}),
  };
}
