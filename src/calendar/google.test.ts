import { describe, it, expect } from "vitest";
import { GoogleCalendarConnector, RECONNECT_MESSAGE, CALENDAR_EVENTS_SCOPE } from "./google";
import { buildConsentUrl, exchangeAuthCode } from "./consent";
import type { CalendarEventInput } from "../contracts";

// All identifiers, secrets, and calendar IDs below are synthetic.
const CAL = "test-calendar@example.com";
// Valid base32hex (a-v, 0-9) synthetic ID.
const EVENT_ID = "pcrmsample0000000000000000000000000000000000000000";
const CLIENT_ID = "synthetic-client.example";
const CLIENT_SECRET = "synthetic-secret-value";
const REFRESH = "synthetic-refresh-token-value";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

type Reply = Response | Error;
type Handler = (call: Call) => Reply;

/** Mock fetch that records every call and answers from a handler. */
function mockFetch(handler: Handler) {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    const reply = handler(call);
    if (reply instanceof Error) throw reply;
    return reply;
  }) as typeof fetch;
  return { fetchFn, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const tokenOk = () => json(200, { access_token: "synthetic-access-token", expires_in: 3600, token_type: "Bearer" });

const input: CalendarEventInput = {
  eventId: EVENT_ID,
  title: "Dinner with Maya",
  startIso: "2027-01-07T19:00:00-08:00",
  endIso: "2027-01-07T20:30:00-08:00",
  timeZone: "America/Los_Angeles",
  location: "Tamarine",
};

const eventsPath = `/calendar/v3/calendars/${encodeURIComponent(CAL)}/events`;

function connector(fetchFn: typeof fetch, now = () => 1_000_000) {
  return new GoogleCalendarConnector({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH,
    calendarId: CAL,
    timeZone: "America/Los_Angeles",
    fetch: fetchFn,
    now,
  });
}

/** Route by method and path. The token endpoint is always answered with tokenOk unless overridden. */
function route(opts: { token?: () => Reply; api: (call: Call) => Reply }): Handler {
  return (call) => {
    if (call.url.startsWith(TOKEN_URL)) return (opts.token ?? tokenOk)();
    return opts.api(call);
  };
}

describe("GoogleCalendarConnector: token exchange", () => {
  it("exchanges the refresh token with the form-encoded grant and calls the events API with a bearer token", async () => {
    const { fetchFn, calls } = mockFetch(route({ api: () => json(200, { id: EVENT_ID, htmlLink: "https://calendar.example/event" }) }));
    await connector(fetchFn).create(input);

    const tokenCall = calls[0]!;
    expect(tokenCall.url).toBe(TOKEN_URL);
    expect(tokenCall.method).toBe("POST");
    const form = new URLSearchParams(tokenCall.body);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe(REFRESH);
    expect(form.get("client_id")).toBe(CLIENT_ID);

    expect(calls[1]!.headers.authorization).toBe("Bearer synthetic-access-token");
  });

  it("reuses a cached access token until shortly before it expires", async () => {
    let now = 1_000_000;
    const { fetchFn, calls } = mockFetch(route({ api: () => json(200, { id: EVENT_ID }) }));
    const c = connector(fetchFn, () => now);
    await c.create(input);
    await c.update(EVENT_ID, { title: "Renamed" });
    expect(calls.filter((x) => x.url.startsWith(TOKEN_URL))).toHaveLength(1);

    now += 3600_000; // past expiry
    await c.update(EVENT_ID, { title: "Renamed again" });
    expect(calls.filter((x) => x.url.startsWith(TOKEN_URL))).toHaveLength(2);
  });

  it("returns failed with a reconnect message when the refresh token is revoked or expired", async () => {
    const { fetchFn, calls } = mockFetch(
      route({ token: () => json(400, { error: "invalid_grant", error_description: "synthetic" }), api: () => json(200, {}) }),
    );
    const result = await connector(fetchFn).create(input);
    expect(result.status).toBe("failed");
    expect(result.detail).toBe(RECONNECT_MESSAGE);
    expect(result.detail).toContain("consent helper");
    expect(calls.some((c) => c.url.startsWith(eventsPath) || c.url.includes("/events"))).toBe(false);
  });

  it("returns failed without writing when the token endpoint is unreachable or erroring", async () => {
    const down = mockFetch(route({ token: () => new TypeError("synthetic network down"), api: () => json(200, {}) }));
    const r1 = await connector(down.fetchFn).create(input);
    expect(r1.status).toBe("failed");
    expect(r1.detail).toContain("Nothing was written");
    expect(down.calls.some((c) => c.url.includes("/events"))).toBe(false);

    const err500 = mockFetch(route({ token: () => json(500, {}), api: () => json(200, {}) }));
    expect((await connector(err500.fetchFn).create(input)).status).toBe("failed");
  });
});

describe("GoogleCalendarConnector: create", () => {
  it("inserts with the stable event ID, the configured calendar, sendUpdates=none, and no attendees", async () => {
    const { fetchFn, calls } = mockFetch(
      route({ api: () => json(200, { id: EVENT_ID, htmlLink: "https://calendar.example/event?eid=synthetic" }) }),
    );
    const result = await connector(fetchFn).create(input);

    expect(result).toEqual({
      actionId: EVENT_ID,
      kind: "calendar.create",
      status: "succeeded",
      providerId: EVENT_ID,
      link: "https://calendar.example/event?eid=synthetic",
      detail: "Calendar event created.",
    });

    const post = calls.find((c) => c.method === "POST" && !c.url.startsWith(TOKEN_URL))!;
    expect(post.url).toBe(`https://www.googleapis.com/calendar/v3/calendars/test-calendar%40example.com/events?sendUpdates=none`);
    const body = JSON.parse(post.body!) as Record<string, unknown>;
    expect(body.id).toBe(EVENT_ID);
    expect(body.summary).toBe("Dinner with Maya");
    expect(body.start).toEqual({ dateTime: input.startIso, timeZone: "America/Los_Angeles" });
    expect(body.end).toEqual({ dateTime: input.endIso, timeZone: "America/Los_Angeles" });
    expect(body.location).toBe("Tamarine");
    expect(body).not.toHaveProperty("attendees");
  });

  it("never sends attendees, even when a caller passes an extra field through", async () => {
    const { fetchFn, calls } = mockFetch(route({ api: () => json(200, { id: EVENT_ID }) }));
    const sneaky = { ...input, attendees: [{ email: "synthetic@example.com" }] } as CalendarEventInput;
    await connector(fetchFn).create(sneaky);
    const body = JSON.parse(calls.find((c) => c.method === "POST" && !c.url.startsWith(TOKEN_URL))!.body!) as Record<string, unknown>;
    expect(body).not.toHaveProperty("attendees");
    expect(calls.map((c) => c.url).join("\n")).not.toMatch(/attendees/);
  });

  it("treats 409 as already created: reconciles with GET and reports success, not failure", async () => {
    const { fetchFn, calls } = mockFetch(
      route({
        api: (c) => {
          if (c.method === "POST") return json(409, { error: { code: 409 } });
          return json(200, { id: EVENT_ID, status: "confirmed", start: { dateTime: input.startIso }, htmlLink: "https://calendar.example/e" });
        },
      }),
    );
    const result = await connector(fetchFn).create(input);
    expect(result.status).toBe("succeeded");
    expect(result.providerId).toBe(EVENT_ID);
    expect(result.link).toBe("https://calendar.example/e");
    expect(calls.filter((c) => c.method === "POST" && !c.url.startsWith(TOKEN_URL))).toHaveLength(1);
    const get = calls.find((c) => c.method === "GET" && c.url.endsWith(`/events/${EVENT_ID}`));
    expect(get).toBeDefined();
  });

  it("does not claim success when the 409 event is cancelled", async () => {
    const { fetchFn } = mockFetch(
      route({
        api: (c) => (c.method === "POST" ? json(409, {}) : json(200, { id: EVENT_ID, status: "cancelled" })),
      }),
    );
    const result = await connector(fetchFn).create(input);
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("cancelled");
  });

  it("does not claim success when the 409 event has a different start time", async () => {
    const { fetchFn } = mockFetch(
      route({
        api: (c) =>
          c.method === "POST"
            ? json(409, {})
            : json(200, { id: EVENT_ID, status: "confirmed", start: { dateTime: "2027-01-08T19:00:00-08:00" } }),
      }),
    );
    const result = await connector(fetchFn).create(input);
    expect(result.status).toBe("uncertain");
    expect(result.detail).toContain("different time");
  });

  it("is uncertain when the 409 cannot be confirmed by GET", async () => {
    const { fetchFn } = mockFetch(route({ api: (c) => (c.method === "POST" ? json(409, {}) : json(500, {})) }));
    expect((await connector(fetchFn).create(input)).status).toBe("uncertain");
  });

  it("is uncertain on a network error after the POST, and a retry with the same ID is safe", async () => {
    let attempts = 0;
    const { fetchFn } = mockFetch(
      route({
        api: (c) => {
          if (c.method !== "POST") return json(200, {});
          attempts += 1;
          if (attempts === 1) return new TypeError("synthetic socket reset") as unknown as Reply;
          return json(409, {});
        },
      }),
    );
    const c = connector(fetchFn);
    const first = await c.create(input);
    expect(first.status).toBe("uncertain");
    expect(first.providerId).toBe(EVENT_ID);
    // Retry with the same event ID. Google answers 409, which reconciles as success.
    const get = await c.create(input);
    expect(get.status).toBe("succeeded");
  });

  it("is uncertain on 5xx, since the write may have applied", async () => {
    const { fetchFn } = mockFetch(route({ api: () => json(503, {}) }));
    const result = await connector(fetchFn).create(input);
    expect(result.status).toBe("uncertain");
  });

  it("returns failed with a reconnect message on 401 and drops the cached token", async () => {
    let tokenCalls = 0;
    const { fetchFn } = mockFetch(
      route({
        token: () => {
          tokenCalls += 1;
          return tokenOk();
        },
        api: () => json(401, {}),
      }),
    );
    const c = connector(fetchFn);
    const result = await c.create(input);
    expect(result.status).toBe("failed");
    expect(result.detail).toBe(RECONNECT_MESSAGE);
    await c.create(input);
    expect(tokenCalls).toBe(2);
  });

  it("returns failed with reconnect guidance on insufficientPermissions", async () => {
    const { fetchFn } = mockFetch(
      route({ api: () => json(403, { error: { errors: [{ reason: "insufficientPermissions" }] } }) }),
    );
    const result = await connector(fetchFn).create(input);
    expect(result).toMatchObject({ status: "failed", detail: RECONNECT_MESSAGE });
  });

  it("returns failed with a rate-limit message on quota errors", async () => {
    const { fetchFn } = mockFetch(route({ api: () => json(403, { error: { errors: [{ reason: "rateLimitExceeded" }] } }) }));
    const result = await connector(fetchFn).create(input);
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("rate or quota");
  });

  it("returns failed with a calendar-access message on 404", async () => {
    const { fetchFn } = mockFetch(route({ api: () => json(404, {}) }));
    const result = await connector(fetchFn).create(input);
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("GOOGLE_CALENDAR_ID");
  });

  it("returns failed when Google rejects the event data (400)", async () => {
    const { fetchFn } = mockFetch(route({ api: () => json(400, {}) }));
    const result = await connector(fetchFn).create(input);
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("400");
  });

  it("validates before any network call: bad ID, missing offset, end before start", async () => {
    const { fetchFn, calls } = mockFetch(route({ api: () => json(200, {}) }));
    const c = connector(fetchFn);
    expect((await c.create({ ...input, eventId: "NOT-VALID" })).status).toBe("failed");
    expect((await c.create({ ...input, startIso: "2027-01-07T19:00:00" })).status).toBe("failed");
    expect((await c.create({ ...input, endIso: "2027-01-07T18:00:00-08:00" })).status).toBe("failed");
    expect((await c.create({ ...input, title: "  " })).status).toBe("failed");
    expect(calls).toHaveLength(0);
  });
});

describe("GoogleCalendarConnector: update", () => {
  it("patches the same event with only the changed fields, sendUpdates=none, and no attendees", async () => {
    const { fetchFn, calls } = mockFetch(
      route({ api: () => json(200, { id: EVENT_ID, htmlLink: "https://calendar.example/e" }) }),
    );
    const result = await connector(fetchFn).update(EVENT_ID, {
      startIso: "2027-01-07T19:30:00-08:00",
      endIso: "2027-01-07T21:00:00-08:00",
    });
    expect(result).toEqual({
      actionId: EVENT_ID,
      kind: "calendar.update",
      status: "succeeded",
      providerId: EVENT_ID,
      link: "https://calendar.example/e",
      detail: "Calendar event updated.",
    });
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.url).toBe(
      `https://www.googleapis.com/calendar/v3/calendars/test-calendar%40example.com/events/${EVENT_ID}?sendUpdates=none`,
    );
    const body = JSON.parse(patch.body!) as Record<string, unknown>;
    expect(body).toEqual({
      start: { dateTime: "2027-01-07T19:30:00-08:00", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2027-01-07T21:00:00-08:00", timeZone: "America/Los_Angeles" },
    });
    expect(body).not.toHaveProperty("attendees");
  });

  it("sends only the location when only the location changes", async () => {
    const { fetchFn, calls } = mockFetch(route({ api: () => json(200, { id: EVENT_ID }) }));
    await connector(fetchFn).update(EVENT_ID, { location: "Synthetic Bistro" });
    expect(JSON.parse(calls.find((c) => c.method === "PATCH")!.body!)).toEqual({ location: "Synthetic Bistro" });
  });

  it("refuses a time change that lacks both start and end", async () => {
    const { fetchFn, calls } = mockFetch(route({ api: () => json(200, {}) }));
    const result = await connector(fetchFn).update(EVENT_ID, { startIso: "2027-01-07T19:30:00-08:00" });
    expect(result.status).toBe("failed");
    expect(calls).toHaveLength(0);
  });

  it("refuses an empty patch and an invalid event ID without calling Google", async () => {
    const { fetchFn, calls } = mockFetch(route({ api: () => json(200, {}) }));
    const c = connector(fetchFn);
    expect((await c.update(EVENT_ID, {})).status).toBe("failed");
    expect((await c.update("BAD-ID", { title: "x" })).status).toBe("failed");
    expect(calls).toHaveLength(0);
  });

  it("returns failed when the event no longer exists on the configured calendar", async () => {
    const { fetchFn } = mockFetch(route({ api: () => json(404, {}) }));
    const result = await connector(fetchFn).update(EVENT_ID, { title: "Renamed" });
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("not found");
  });

  it("is uncertain on a network error, and retrying the same patch is safe", async () => {
    const { fetchFn } = mockFetch(route({ api: () => new TypeError("synthetic network down") as unknown as Reply }));
    const result = await connector(fetchFn).update(EVENT_ID, { title: "Renamed" });
    expect(result.status).toBe("uncertain");
  });

  it("returns failed with reconnect guidance when authorization is revoked", async () => {
    const { fetchFn } = mockFetch(route({ token: () => json(400, { error: "invalid_grant" }), api: () => json(200, {}) }));
    const result = await connector(fetchFn).update(EVENT_ID, { title: "Renamed" });
    expect(result).toMatchObject({ status: "failed", detail: RECONNECT_MESSAGE });
  });
});

describe("GoogleCalendarConnector: configuration", () => {
  it("requires non-empty configuration", () => {
    expect(
      () =>
        new GoogleCalendarConnector({
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          refreshToken: "",
          calendarId: CAL,
          timeZone: "America/Los_Angeles",
        }),
    ).toThrow(/refreshToken/);
  });
});

describe("consent helper", () => {
  it("builds a consent URL with the narrow events scope, offline access, and forced consent", () => {
    const url = new URL(
      buildConsentUrl({ clientId: CLIENT_ID, redirectUri: "http://localhost/synthetic", state: "synthetic-state" }),
    );
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("scope")).toBe(CALENDAR_EVENTS_SCOPE);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.toString()).not.toContain(CLIENT_SECRET);
  });

  it("exchanges an authorization code for a refresh token", async () => {
    const { fetchFn, calls } = mockFetch(() => json(200, { refresh_token: REFRESH, scope: CALENDAR_EVENTS_SCOPE }));
    const result = await exchangeAuthCode({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: "http://localhost/synthetic",
      code: "synthetic-code",
      fetch: fetchFn,
    });
    expect(result).toEqual({ refreshToken: REFRESH, scope: CALENDAR_EVENTS_SCOPE });
    expect(new URLSearchParams(calls[0]!.body).get("grant_type")).toBe("authorization_code");
  });

  it("fails actionably when Google returns no refresh token, without echoing secrets", async () => {
    const { fetchFn } = mockFetch(() => json(200, { access_token: "synthetic" }));
    const err = await exchangeAuthCode({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: "http://localhost/synthetic",
      code: "synthetic-code",
      fetch: fetchFn,
    }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("no refresh token");
    expect((err as Error).message).not.toContain(CLIENT_SECRET);
  });

  it("reports only Google's error code when the code is rejected", async () => {
    const { fetchFn } = mockFetch(() => json(400, { error: "invalid_grant", error_description: "synthetic-detail" }));
    const err = await exchangeAuthCode({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: "http://localhost/synthetic",
      code: "synthetic-code",
      fetch: fetchFn,
    }).catch((e: unknown) => e as Error);
    expect((err as Error).message).toContain("invalid_grant");
    expect((err as Error).message).not.toContain("synthetic-detail");
  });
});
