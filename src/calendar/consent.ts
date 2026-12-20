import { CALENDAR_EVENTS_SCOPE, GOOGLE_TOKEN_URL } from "./google";

/** Google's OAuth 2.0 authorization endpoint for web and installed apps. */
export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";

export interface ConsentUrlOptions {
  clientId: string;
  redirectUri: string;
  state: string;
}

/**
 * Build the consent URL. access_type=offline and prompt=consent make Google issue a
 * refresh token even when the owner has consented before.
 */
export function buildConsentUrl(opts: ConsentUrlOptions): string {
  if (!opts.clientId || !opts.redirectUri || !opts.state) {
    throw new Error("buildConsentUrl requires clientId, redirectUri, and state");
  }
  const url = new URL(GOOGLE_AUTH_URL);
  url.search = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: "code",
    scope: CALENDAR_EVENTS_SCOPE,
    access_type: "offline",
    prompt: "consent",
    state: opts.state,
  }).toString();
  return url.toString();
}

export interface ExchangeOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
  fetch?: typeof fetch;
}

export interface ExchangeResult {
  refreshToken: string;
  scope?: string;
}

/**
 * Exchange the one-time authorization code for a refresh token.
 * Error messages carry only Google's error code, never the response body or secrets.
 */
export async function exchangeAuthCode(opts: ExchangeOptions): Promise<ExchangeResult> {
  const fetchFn = opts.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const res = await fetchFn(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      redirect_uri: opts.redirectUri,
      code: opts.code,
    }).toString(),
  });

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }

  if (!res.ok) {
    const code = body && typeof body === "object" ? (body as Record<string, unknown>).error : undefined;
    throw new Error(
      `Google rejected the authorization code (status ${res.status}${typeof code === "string" ? `, ${code}` : ""}). ` +
        "Codes are single-use and expire quickly; start again with a fresh consent URL.",
    );
  }

  const record = (body ?? {}) as Record<string, unknown>;
  if (typeof record.refresh_token !== "string" || record.refresh_token === "") {
    throw new Error(
      "Google returned no refresh token. Remove this app from the Google account's third-party access list, then repeat consent with the URL from buildConsentUrl.",
    );
  }
  return {
    refreshToken: record.refresh_token,
    ...(typeof record.scope === "string" ? { scope: record.scope } : {}),
  };
}
