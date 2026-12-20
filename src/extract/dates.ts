import { DateTime } from "luxon";

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
const HM = /^(\d{2}):(\d{2})$/;

/** True for a real calendar date in YYYY-MM-DD form (rejects 2027-02-30). */
export function isValidYmd(s: string): boolean {
  const m = YMD.exec(s);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** True for HH:MM on a 24-hour clock. */
export function isValidHm(s: string): boolean {
  const m = HM.exec(s);
  if (!m) return false;
  return Number(m[1]) < 24 && Number(m[2]) < 60;
}

const WEEKDAYS: Record<string, number> = {
  mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5,
  sat: 6, saturday: 6, sun: 7, sunday: 7,
};

/**
 * Resolve a model-provided date phrase against the message timestamp and zone.
 * Handles: YYYY-MM-DD, today, tomorrow, and weekday names.
 * A weekday means the same day or the next one on/after today; "next <weekday>"
 * always means a day strictly after today. Anything else returns undefined so the
 * calendar flow asks the user instead of guessing.
 */
export function resolveDateText(text: string | null | undefined, receivedAtIso: string, zone: string): string | undefined {
  if (!text) return undefined;
  const t = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!t) return undefined;
  if (isValidYmd(t)) return t;
  const now = DateTime.fromISO(receivedAtIso, { setZone: true }).setZone(zone);
  if (!now.isValid) return undefined;
  const today = now.startOf("day");
  if (t === "today") return today.toFormat("yyyy-LL-dd");
  if (t === "tomorrow") return today.plus({ days: 1 }).toFormat("yyyy-LL-dd");
  const m = /^(next |this )?([a-z]+)$/.exec(t);
  if (!m) return undefined;
  const target = WEEKDAYS[m[2] ?? ""];
  if (target === undefined) return undefined;
  let delta = (target - today.weekday + 7) % 7;
  if (m[1] === "next " && delta === 0) delta = 7;
  return today.plus({ days: delta }).toFormat("yyyy-LL-dd");
}

/**
 * Resolve a time phrase. Accepts HH:MM (24h), "7 pm", "7:30pm", "7:30 p.m.", "noon".
 * A bare hour such as "7" is ambiguous and returns undefined so the caller asks.
 */
export function resolveTimeText(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  const t = text.trim().toLowerCase().replace(/\./g, "").replace(/\s+/g, " ");
  if (!t) return undefined;
  if (t === "noon") return "12:00";
  if (isValidHm(t)) return t;
  const m = /^(\d{1,2})(?::(\d{2}))?\s?(am|pm)$/.exec(t);
  if (!m) return undefined;
  const hour12 = Number(m[1]);
  const minute = Number(m[2] ?? "0");
  if (hour12 < 1 || hour12 > 12 || minute >= 60) return undefined;
  const hour = (hour12 % 12) + (m[3] === "pm" ? 12 : 0);
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}
