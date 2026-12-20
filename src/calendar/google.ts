import type { ActionResult, CalendarConnector, CalendarEventInput } from "../contracts";
import { isValidGoogleEventId } from "./ids";

/** Narrow events scope. Do not widen to calendar (full) or calendar.readonly. */
export const CALENDAR_EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_CALENDAR_API = "https://www.googleapis.com/calendar/v3";

export const RECONNECT_MESSAGE =
  "Google Calendar authorization failed or was revoked. Run the consent helper in docs/calendar.md to get a new refresh token, store it as the GOOGLE_REFRESH_TOKEN secret, then retry.";

/** Refresh this long before the access token expires. */
const TOKEN_SAFETY_MS = 60_000;
const AUTH_ERROR_CODES = new Set(["invalid_grant", "unauthorized_client", "invalid_client"]);
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "dailyLimitExceeded"]);

export interface GoogleCalendarOptions {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** The one calendar this connector may write to. */
  calendarId: string;
  /** Default zone for updates that set times without a zone. */
  timeZone: string;
  /** Injected fetch. Tests pass a mock. */
  fetch?: typeof fetch;
  /** Injected clock in epoch milliseconds. */
  now?: () => number;
}

/** Authorization is missing, expired, or revoked. The owner must re-consent. */
class AuthFailure extends Error {}
/** Google did not confirm the request (network error, 5xx, unknown status). */
class Unconfirmed extends Error {}

interface ApiResponse {
  status: number;
  body: unknown;
}

const OFFSET_SUFFIX = /(Z|[+-]\d{2}:\d{2})$/;

function validateTimes(startIso: string, endIso: string): string | undefined {
  if (!OFFSET_SUFFIX.test(startIso) || !OFFSET_SUFFIX.test(endIso)) {
    return "start and end must be ISO 8601 with an explicit offset";
  }
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (Number.isNaN(start) || Number.isNaN(end)) return "start or end is not a valid time";
  if (end <= start) return "end must be after start";
  return undefined;
}

function failed(actionId: string, kind: string, detail: string, providerId?: string): ActionResult {
  return { actionId, kind, status: "failed", detail, ...(providerId ? { providerId } : {}) };
}

function uncertain(actionId: string, kind: string, detail: string, providerId?: string): ActionResult {
  return { actionId, kind, status: "uncertain", detail, ...(providerId ? { providerId } : {}) };
}

function readField(body: unknown, key: string): unknown {
  return body && typeof body === "object" ? (body as Record<string, unknown>)[key] : undefined;
}

function errorReason(body: unknown): string | undefined {
  const error = readField(body, "error");
  const errors = readField(error, "errors");
  if (Array.isArray(errors) && errors[0]) {
    const reason = readField(errors[0], "reason");
    return typeof reason === "string" ? reason : undefined;
  }
  return undefined;
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

/**
 * Google Calendar connector for one configured calendar.
 *
 * - create() inserts with a caller-supplied event ID. A 409 means the event already
 *   exists, so it is reconciled with GET rather than reported as a failure.
 * - update() patches the same event and never sends attendees, so no invitations go out.
 * - Errors that prove nothing was written are "failed". Errors where Google may have
 *   applied the write are "uncertain". Event IDs are safe to retry.
 */
export class GoogleCalendarConnector implements CalendarConnector {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private token: { value: string; expiresAtMs: number } | null = null;

  constructor(private readonly opts: GoogleCalendarOptions) {
    for (const [name, value] of Object.entries({
      clientId: opts.clientId,
      clientSecret: opts.clientSecret,
      refreshToken: opts.refreshToken,
      calendarId: opts.calendarId,
      timeZone: opts.timeZone,
    })) {
      if (!value || value.trim() === "") throw new Error(`GoogleCalendarConnector: ${name} is required`);
    }
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.now = opts.now ?? (() => Date.now());
  }

  private eventsUrl(): string {
    return `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(this.opts.calendarId)}/events`;
  }

  private eventUrl(eventId: string): string {
    return `${this.eventsUrl()}/${encodeURIComponent(eventId)}`;
  }

  /** Exchange the refresh token for an access token, cached until shortly before expiry. */
  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAtMs - TOKEN_SAFETY_MS > this.now()) return this.token.value;

    let res: Response;
    try {
      res = await this.fetchFn(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: this.opts.clientId,
          client_secret: this.opts.clientSecret,
          refresh_token: this.opts.refreshToken,
        }).toString(),
      });
    } catch {
      throw new Unconfirmed("could not reach the Google token endpoint");
    }

    if (!res.ok) {
      const body = await readJson(res);
      const code = readField(body, "error");
      if (typeof code === "string" && AUTH_ERROR_CODES.has(code)) throw new AuthFailure("token refresh rejected");
      if (res.status === 400 || res.status === 401) throw new AuthFailure("token refresh rejected");
      throw new Unconfirmed(`token endpoint returned status ${res.status}`);
    }

    const body = await readJson(res);
    const accessToken = readField(body, "access_token");
    const expiresIn = readField(body, "expires_in");
    if (typeof accessToken !== "string" || accessToken === "") {
      throw new Unconfirmed("token response had no access token");
    }
    const lifetimeMs = (typeof expiresIn === "number" ? expiresIn : 3600) * 1000;
    this.token = { value: accessToken, expiresAtMs: this.now() + lifetimeMs };
    return accessToken;
  }

  private async send(token: string, method: string, url: string, body?: unknown): Promise<ApiResponse> {
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Unconfirmed("network error contacting Google Calendar");
    }
    return { status: res.status, body: await readJson(res) };
  }

  /** Map a non-success response to an ActionResult. Only 5xx and unknown statuses stay uncertain. */
  private mapError(actionId: string, kind: string, res: ApiResponse, providerId?: string): ActionResult {
    if (res.status === 401) {
      this.token = null;
      return failed(actionId, kind, RECONNECT_MESSAGE, providerId);
    }
    if (res.status === 403) {
      const reason = errorReason(res.body);
      if (reason && RATE_LIMIT_REASONS.has(reason)) {
        return failed(actionId, kind, "Google Calendar rate or quota limit reached. Nothing was written; retry later.", providerId);
      }
      if (reason === "insufficientPermissions") return failed(actionId, kind, RECONNECT_MESSAGE, providerId);
      return failed(actionId, kind, "The authorized Google account cannot write to the configured calendar. Share it with write access.", providerId);
    }
    if (res.status === 404) {
      return failed(actionId, kind, "The configured Google calendar or event was not found. Check GOOGLE_CALENDAR_ID and that it is shared with the authorized account.", providerId);
    }
    if (res.status === 400 || res.status === 410 || res.status === 429) {
      return failed(actionId, kind, `Google Calendar did not accept the request (status ${res.status}). Nothing was written.`, providerId);
    }
    return uncertain(actionId, kind, `Google Calendar returned status ${res.status}; the write may or may not have applied. Retry with the same event ID.`, providerId);
  }

  private authOrTokenFailure(actionId: string, kind: string, err: unknown): ActionResult {
    if (err instanceof AuthFailure) return failed(actionId, kind, RECONNECT_MESSAGE);
    // Token refresh happens before any write, so nothing was created.
    return failed(actionId, kind, "Could not reach Google to refresh calendar access. Nothing was written; retry later.");
  }

  async create(e: CalendarEventInput): Promise<ActionResult> {
    const actionId = e.eventId;
    const kind = "calendar.create";
    if (!isValidGoogleEventId(e.eventId)) return failed(actionId, kind, "Event ID is not a valid Google event ID.");
    if (!e.title || e.title.trim() === "") return failed(actionId, kind, "Event title is required.");
    const timeError = validateTimes(e.startIso, e.endIso);
    if (timeError) return failed(actionId, kind, timeError);

    let token: string;
    try {
      token = await this.accessToken();
    } catch (err) {
      return this.authOrTokenFailure(actionId, kind, err);
    }

    const body = {
      id: e.eventId,
      summary: e.title.trim(),
      start: { dateTime: e.startIso, timeZone: e.timeZone },
      end: { dateTime: e.endIso, timeZone: e.timeZone },
      ...(e.location ? { location: e.location } : {}),
    };

    let res: ApiResponse;
    try {
      res = await this.send(token, "POST", `${this.eventsUrl()}?sendUpdates=none`, body);
    } catch {
      // The request may have reached Google, so the outcome is unknown. The stable ID makes a retry safe.
      return uncertain(actionId, kind, "Google Calendar did not confirm the event. Retry with the same event ID; it will not duplicate.", e.eventId);
    }

    if (res.status === 200 || res.status === 201) {
      return {
        actionId,
        kind,
        status: "succeeded",
        providerId: e.eventId,
        ...(typeof readField(res.body, "htmlLink") === "string" ? { link: readField(res.body, "htmlLink") as string } : {}),
        detail: "Calendar event created.",
      };
    }
    if (res.status === 409) return this.reconcileCreate(actionId, kind, token, e);
    return this.mapError(actionId, kind, res, e.eventId);
  }

  /** The event ID already exists. Confirm it is our event instead of treating this as a failure. */
  private async reconcileCreate(actionId: string, kind: string, token: string, e: CalendarEventInput): Promise<ActionResult> {
    let res: ApiResponse;
    try {
      res = await this.send(token, "GET", this.eventUrl(e.eventId));
    } catch {
      return uncertain(actionId, kind, "The event ID already exists and could not be confirmed. Do not create a new event; reconcile later.", e.eventId);
    }

    if (res.status === 200) {
      if (readField(res.body, "status") === "cancelled") {
        return failed(actionId, kind, "An event with this ID was cancelled earlier. A new action ID is needed to create it again.", e.eventId);
      }
      const start = readField(readField(res.body, "start"), "dateTime");
      if (typeof start === "string" && Date.parse(start) !== Date.parse(e.startIso)) {
        return uncertain(actionId, kind, "An event with this ID exists at a different time. Not overwriting it; review the calendar.", e.eventId);
      }
      const link = readField(res.body, "htmlLink");
      return {
        actionId,
        kind,
        status: "succeeded",
        providerId: e.eventId,
        ...(typeof link === "string" ? { link } : {}),
        detail: "Calendar event already existed for this action and was confirmed by ID.",
      };
    }
    if (res.status === 401 || res.status === 403) return this.mapError(actionId, kind, res, e.eventId);
    return uncertain(actionId, kind, "The event ID already exists and could not be confirmed. Do not create a new event; reconcile later.", e.eventId);
  }

  async update(eventId: string, e: Partial<CalendarEventInput>): Promise<ActionResult> {
    const actionId = eventId;
    const kind = "calendar.update";
    if (!isValidGoogleEventId(eventId)) return failed(actionId, kind, "Event ID is not a valid Google event ID.");

    // Build the patch from explicit fields only. Attendees and other fields are never sent.
    const patch: Record<string, unknown> = {};
    if (e.title !== undefined) {
      if (e.title.trim() === "") return failed(actionId, kind, "Event title cannot be empty.", eventId);
      patch.summary = e.title.trim();
    }
    if (e.startIso !== undefined || e.endIso !== undefined) {
      if (e.startIso === undefined || e.endIso === undefined) {
        return failed(actionId, kind, "Changing the time requires both startIso and endIso.", eventId);
      }
      const timeError = validateTimes(e.startIso, e.endIso);
      if (timeError) return failed(actionId, kind, timeError, eventId);
      const timeZone = e.timeZone ?? this.opts.timeZone;
      patch.start = { dateTime: e.startIso, timeZone };
      patch.end = { dateTime: e.endIso, timeZone };
    }
    if (e.location !== undefined) patch.location = e.location;
    if (Object.keys(patch).length === 0) return failed(actionId, kind, "Nothing to update.", eventId);

    let token: string;
    try {
      token = await this.accessToken();
    } catch (err) {
      return this.authOrTokenFailure(actionId, kind, err);
    }

    let res: ApiResponse;
    try {
      res = await this.send(token, "PATCH", `${this.eventUrl(eventId)}?sendUpdates=none`, patch);
    } catch {
      return uncertain(actionId, kind, "Google Calendar did not confirm the update. Retrying the same update is safe.", eventId);
    }

    if (res.status === 200) {
      const link = readField(res.body, "htmlLink");
      return {
        actionId,
        kind,
        status: "succeeded",
        providerId: eventId,
        ...(typeof link === "string" ? { link } : {}),
        detail: "Calendar event updated.",
      };
    }
    return this.mapError(actionId, kind, res, eventId);
  }
}
