const CONTEXT_STOPWORDS = new Set(["the", "and", "for", "from", "with", "met", "at", "inc", "llc"]);

/** Lowercase, strip diacritics, collapse punctuation and whitespace. */
export function normalizeName(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function normalizeEmail(input: string): string {
  return input.trim().toLowerCase();
}

/** Meaningful words from a free-text context phrase (short and stopwords dropped). */
export function contextTokens(input: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!input) return out;
  for (const t of normalizeName(input).split(" ")) {
    if (t.length >= 3 && !CONTEXT_STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

export function sharesToken(a: Set<string>, b: Set<string>): boolean {
  for (const t of a) if (b.has(t)) return true;
  return false;
}

/** Strict YYYY-MM-DD check that rejects impossible dates such as 2027-02-30. */
export function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Stable reference ids (action ids and keys). No brackets or whitespace, so `[id]` markers are unambiguous. */
export function isSafeRef(s: string): boolean {
  return /^[A-Za-z0-9_:.-]{1,200}$/.test(s);
}

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function arrayOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
