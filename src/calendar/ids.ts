/**
 * Stable Google Calendar event IDs.
 *
 * Google accepts caller-supplied event IDs only when they are base32hex:
 * characters 0-9 and a-v, 5 to 1024 characters long. Deriving the ID from the
 * action ID means a retried create reuses the same ID, so Google answers 409
 * instead of creating a duplicate event.
 */

const BASE32HEX_ALPHABET = "0123456789abcdefghijklmnopqrstuv";
const EVENT_ID_PATTERN = /^[0-9a-v]{5,1024}$/;
const ID_PREFIX = "pcrm";
const ID_NAMESPACE = "personal-crm:calendar-event:v1:";

/** RFC 4648 base32hex encoding without padding. */
export function toBase32Hex(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32HEX_ALPHABET[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32HEX_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** True when the value is a Google-acceptable caller-supplied event ID. */
export function isValidGoogleEventId(id: string): boolean {
  return EVENT_ID_PATTERN.test(id);
}

/**
 * Deterministic event ID for a Calendar create action.
 * Same action ID always yields the same event ID (SHA-256 based, 56 chars).
 */
export async function eventIdForAction(actionId: string): Promise<string> {
  if (actionId.trim().length === 0) throw new Error("actionId must be non-empty");
  const data = new TextEncoder().encode(ID_NAMESPACE + actionId);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const id = ID_PREFIX + toBase32Hex(new Uint8Array(digest));
  if (!isValidGoogleEventId(id)) throw new Error("derived event id failed validation");
  return id;
}
