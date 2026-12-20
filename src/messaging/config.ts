/**
 * Messaging configuration. Values come from Worker secrets/vars (never committed).
 * Phone numbers are normalized to E.164 before any comparison.
 */

/** Normalize a phone string to E.164 (`+` and 7-15 digits). Returns undefined if invalid. */
export function normalizePhone(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const compact = value.replace(/[\s()\-.]/g, "");
  return /^\+[1-9]\d{6,14}$/.test(compact) ? compact : undefined;
}

export interface MessagingConfig {
  /** The single approved sender (owner's iPhone number, E.164). */
  ownerPhone: string;
  /** The Sendblue shared line that must receive inbound messages and send replies (E.164). */
  sharedLine: string;
  /** Shared secret that Sendblue echoes in a request header. */
  webhookSecret: string;
  sendblueApiKey: string;
  sendblueApiSecret: string;
}

export type ConfigResult = { ok: true; config: MessagingConfig } | { ok: false; missing: string[] };

/** Raw env bindings as they appear on the Worker. */
export interface MessagingEnvBindings {
  OWNER_PHONE?: string;
  SENDBLUE_SHARED_LINE?: string;
  SENDBLUE_WEBHOOK_SECRET?: string;
  SENDBLUE_API_KEY?: string;
  SENDBLUE_API_SECRET?: string;
}

/** Validates bindings. Fails closed: any missing or malformed value yields ok=false. */
export function loadMessagingConfig(env: MessagingEnvBindings): ConfigResult {
  const missing: string[] = [];
  const ownerPhone = normalizePhone(env.OWNER_PHONE);
  const sharedLine = normalizePhone(env.SENDBLUE_SHARED_LINE);
  if (!ownerPhone) missing.push("OWNER_PHONE");
  if (!sharedLine) missing.push("SENDBLUE_SHARED_LINE");
  if (!env.SENDBLUE_WEBHOOK_SECRET) missing.push("SENDBLUE_WEBHOOK_SECRET");
  if (!env.SENDBLUE_API_KEY) missing.push("SENDBLUE_API_KEY");
  if (!env.SENDBLUE_API_SECRET) missing.push("SENDBLUE_API_SECRET");
  if (missing.length > 0 || !ownerPhone || !sharedLine) return { ok: false, missing };
  return {
    ok: true,
    config: {
      ownerPhone,
      sharedLine,
      webhookSecret: env.SENDBLUE_WEBHOOK_SECRET as string,
      sendblueApiKey: env.SENDBLUE_API_KEY as string,
      sendblueApiSecret: env.SENDBLUE_API_SECRET as string,
    },
  };
}
