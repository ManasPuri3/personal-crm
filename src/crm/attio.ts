import type { ActionResult, Candidate } from "../contracts";
import {
  callOnce,
  callSafe,
  DEFAULT_RETRY,
  defaultSleep,
  describeSafe,
  wrapFetch,
  type HttpDeps,
  type RetryPolicy,
} from "./http";
import {
  arrayOf,
  asRecord,
  asString,
  contextTokens,
  isSafeRef,
  normalizeEmail,
  normalizeName,
  sharesToken,
} from "./util";

export const ATTIO_BASE_URL = "https://api.attio.com/v2";
const DEFAULT_TIMEOUT_MS = 10_000;
const SEARCH_PAGE = 50;
// Attio caps GET /notes at 50 per page (documented range 1-50); a larger limit is rejected.
const NOTE_PAGE = 50;
const NOTE_MAX_PAGES = 20;

export interface AttioOptions {
  token: string;
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  sleep?: (ms: number) => Promise<void>;
}

export type FindResult =
  | { kind: "match"; person: Candidate }
  | { kind: "ambiguous"; candidates: Candidate[] }
  | { kind: "none" };

/** A lookup could not be verified. Callers must not treat this as "none" (that would create duplicates). */
export class CrmLookupError extends Error {}
/** A person create had an unknown outcome. Run findPerson before any retry. */
export class CrmCreateUncertainError extends Error {}
/** A person create was definitively rejected. */
export class CrmCreateRejectedError extends Error {}

interface AttioPerson {
  candidate: Candidate;
  emails: string[];
}

function firstText(values: Record<string, unknown>, slug: string): string | undefined {
  const first = asRecord(arrayOf(values[slug])[0]);
  return asString(first?.value)?.trim() || undefined;
}

function personName(values: Record<string, unknown>): string {
  const first = asRecord(arrayOf(values.name)[0]);
  const full = asString(first?.full_name)?.trim();
  if (full) return full;
  return [asString(first?.first_name), asString(first?.last_name)].filter(Boolean).join(" ").trim();
}

/** UNVERIFIED payload shape: record id under id.record_id, attributes under values. */
function parsePerson(raw: unknown): AttioPerson | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const id = asString(asRecord(rec.id)?.record_id);
  if (!id) return undefined;
  const values = asRecord(rec.values) ?? {};
  const emails = arrayOf(values.email_addresses)
    .map((v) => asString(asRecord(v)?.email_address))
    .filter((e): e is string => e !== undefined);
  const context = [firstText(values, "job_title"), firstText(values, "description")]
    .filter((s): s is string => Boolean(s))
    .join(" ");
  return {
    candidate: { id, name: personName(values), context: context || undefined },
    emails,
  };
}

type NoteLookup = { kind: "found"; noteId?: string } | { kind: "absent" } | { kind: "unknown" };

export class AttioClient {
  private readonly deps: HttpDeps;
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(opts: AttioOptions) {
    if (!opts.token) throw new Error("Attio token is required");
    this.token = opts.token;
    this.baseUrl = (opts.baseUrl ?? ATTIO_BASE_URL).replace(/\/$/, "");
    this.deps = {
      fetch: wrapFetch(opts.fetch),
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      retry: { ...DEFAULT_RETRY, ...opts.retry },
      sleep: opts.sleep ?? defaultSleep,
    };
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
  }

  /**
   * Order: known Attio ID, then exact email, then normalized full name plus context.
   * Never guesses: multiple or unconfirmed candidates come back as ambiguous.
   */
  async findPerson(q: { attioId?: string; email?: string; name: string; context?: string }): Promise<FindResult> {
    if (q.attioId && isSafeRef(q.attioId)) {
      const byId = await this.getPerson(q.attioId);
      if (byId) return { kind: "match", person: byId.candidate };
      // Stale or unknown ID: fall through to email and name rather than trusting it.
    }

    if (q.email) {
      const email = normalizeEmail(q.email);
      const { people, truncated } = await this.queryPeople({ email_addresses: { email_address: { $eq: email } } });
      // Re-check locally: the server may match loosely (substring, case) and must never decide alone.
      const exact = people.filter((p) => p.emails.some((e) => normalizeEmail(e) === email));
      if (exact.length === 1 && !truncated) return { kind: "match", person: exact[0]!.candidate };
      if (exact.length >= 1) return { kind: "ambiguous", candidates: exact.map((p) => p.candidate) };
    }

    const target = normalizeName(q.name);
    if (!target) return { kind: "none" };
    const lastToken = target.split(" ").pop() ?? target;
    const { people, truncated } = await this.queryPeople({ name: { full_name: { $contains: lastToken } } });
    const named = people.filter((p) => normalizeName(p.candidate.name) === target);
    if (named.length === 0) {
      if (truncated) throw new CrmLookupError("Attio name search was truncated; narrow the search");
      return { kind: "none" };
    }

    const wanted = contextTokens(q.context);
    if (wanted.size > 0) {
      const strong = named.filter((p) => sharesToken(wanted, contextTokens(p.candidate.context)));
      if (strong.length === 1 && !truncated) return { kind: "match", person: strong[0]!.candidate };
      if (strong.length >= 1) return { kind: "ambiguous", candidates: strong.map((p) => p.candidate) };
      // Name matches but the context does not confirm it: ask rather than guess.
      return { kind: "ambiguous", candidates: named.map((p) => p.candidate) };
    }

    if (named.length === 1 && !truncated) return { kind: "match", person: named[0]!.candidate };
    return { kind: "ambiguous", candidates: named.map((p) => p.candidate) };
  }

  private async getPerson(id: string): Promise<AttioPerson | undefined> {
    const out = await callSafe(this.deps, {
      method: "GET",
      url: `${this.baseUrl}/objects/people/records/${encodeURIComponent(id)}`,
      headers: this.headers(),
    });
    if (out.kind === "rejected" && (out.status === 404 || out.status === 400)) return undefined;
    if (out.kind !== "ok") throw new CrmLookupError(`Attio lookup by ID unavailable (${describeSafe(out)})`);
    const person = parsePerson(asRecord(out.json)?.data);
    if (!person) throw new CrmLookupError("Attio returned an unreadable person record");
    return person;
  }

  private async queryPeople(filter: Record<string, unknown>): Promise<{ people: AttioPerson[]; truncated: boolean }> {
    const out = await callSafe(this.deps, {
      method: "POST",
      url: `${this.baseUrl}/objects/people/records/query`,
      headers: this.headers(),
      body: JSON.stringify({ filter, limit: SEARCH_PAGE, offset: 0 }),
    });
    if (out.kind !== "ok") throw new CrmLookupError(`Attio search unavailable (${describeSafe(out)})`);
    const data = asRecord(out.json)?.data;
    if (!Array.isArray(data)) throw new CrmLookupError("Attio search returned an unreadable response");
    const people: AttioPerson[] = [];
    for (const row of data) {
      const parsed = parsePerson(row);
      // An unreadable row could be the real match, so fail instead of silently dropping it.
      if (!parsed) throw new CrmLookupError("Attio search returned an unreadable person row");
      people.push(parsed);
    }
    return { people, truncated: data.length >= SEARCH_PAGE };
  }

  /** Creates a person with name and email only. Never overwrites an existing record. Not retried. */
  async createPerson(p: { name: string; email?: string }): Promise<Candidate> {
    const name = p.name.trim();
    if (!name) throw new CrmCreateRejectedError("name is required");
    const parts = name.split(/\s+/);
    const values: Record<string, unknown> = {
      name: [{ first_name: parts[0], last_name: parts.slice(1).join(" ") || undefined, full_name: name }],
    };
    if (p.email) values.email_addresses = [{ email_address: p.email.trim() }];

    const out = await callOnce(this.deps, {
      method: "POST",
      url: `${this.baseUrl}/objects/people/records`,
      headers: this.headers(),
      body: JSON.stringify({ data: { values } }),
    });
    if (out.kind === "ok") {
      const person = parsePerson(asRecord(out.json)?.data);
      if (!person) {
        throw new CrmCreateUncertainError("Person created but response unreadable; run findPerson before retrying");
      }
      return person.candidate;
    }
    if (out.kind === "rejected") throw new CrmCreateRejectedError(`Attio rejected person create (status ${out.status})`);
    if (out.kind === "uncertain") {
      throw new CrmCreateUncertainError("Person create outcome unknown; run findPerson before retrying");
    }
    throw new CrmCreateRejectedError("Person create blocked before sending");
  }

  /**
   * Appends a dated native note. Lists existing notes for the stable actionId marker first, so a
   * prior uncertain attempt is reconciled rather than duplicated. The POST itself is never retried.
   */
  async appendNote(
    personId: string,
    note: { actionId: string; dateIso: string; text: string },
  ): Promise<ActionResult> {
    const base = { actionId: note.actionId, kind: "attio_note" };
    if (!isSafeRef(note.actionId) || !isSafeRef(personId) || !note.text.trim()) {
      return { ...base, status: "failed", detail: "invalid note reference, person id, or empty text" };
    }

    const existing = await this.findNoteByActionId(personId, note.actionId);
    if (existing.kind === "unknown") {
      return {
        ...base,
        status: "uncertain",
        detail: "could not check existing notes; nothing was sent; re-run to reconcile",
      };
    }
    if (existing.kind === "found") {
      return {
        ...base,
        status: "succeeded",
        providerId: existing.noteId,
        detail: "already recorded; reconciled from existing note",
      };
    }

    const out = await callOnce(this.deps, {
      method: "POST",
      url: `${this.baseUrl}/notes`,
      headers: this.headers(),
      body: JSON.stringify({
        data: {
          parent_object: "people",
          parent_record_id: personId,
          title: `[${note.actionId}] ${note.dateIso}`,
          format: "plaintext",
          content: `${note.dateIso}\n${note.text}`,
        },
      }),
    });
    if (out.kind === "ok") {
      const noteId = asString(asRecord(asRecord(asRecord(out.json)?.data)?.id)?.note_id);
      return { ...base, status: "succeeded", providerId: noteId, detail: "note created" };
    }
    if (out.kind === "rejected") {
      return { ...base, status: "failed", detail: `Attio rejected note (status ${out.status})` };
    }
    if (out.kind === "uncertain") {
      return {
        ...base,
        status: "uncertain",
        detail: "note outcome unknown; re-run with the same actionId to reconcile before any resend",
      };
    }
    return { ...base, status: "failed", detail: "note blocked before sending" };
  }

  private async findNoteByActionId(personId: string, actionId: string): Promise<NoteLookup> {
    const marker = `[${actionId}]`;
    for (let page = 0; page < NOTE_MAX_PAGES; page++) {
      const url =
        `${this.baseUrl}/notes?parent_object=people` +
        `&parent_record_id=${encodeURIComponent(personId)}&limit=${NOTE_PAGE}&offset=${page * NOTE_PAGE}`;
      const out = await callSafe(this.deps, { method: "GET", url, headers: this.headers() });
      if (out.kind !== "ok") return { kind: "unknown" };
      const data = asRecord(out.json)?.data;
      if (!Array.isArray(data)) return { kind: "unknown" };
      for (const item of data) {
        const note = asRecord(item);
        if (!note) continue;
        if ((asString(note.title) ?? "").includes(marker)) {
          return { kind: "found", noteId: asString(asRecord(note.id)?.note_id) };
        }
      }
      if (data.length < NOTE_PAGE) return { kind: "absent" };
    }
    return { kind: "unknown" };
  }
}
