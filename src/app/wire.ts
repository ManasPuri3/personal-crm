import { Config, type ActionResult, type Budget, type CalendarConnector, type CrmConnector, type Extractor, type InboundMessage, type Intent, type LocalCommand } from "../contracts";
import { GoogleCalendarConnector } from "../calendar";
import { AirtableClient, AttioClient, type CallCounter } from "../crm";
import { D1Budget, ExtractConfig, ModelExtractor, d1Storage } from "../extract";
import { budgetLimitsFrom } from "../extract/budget";
import { SendblueMessenger } from "../messaging/sendblue-reply";
import { createD1AppStore, type AppD1Like } from "./d1-store";
import type { UsageReporter } from "./index";
import type { AppDeps } from "./types";

/** Secrets and vars the app needs beyond the messaging bindings. Names only; values live in Worker secrets. */
export interface AppEnv {
  DB: AppD1Like;
  TIMEZONE?: string;
  ATTIO_TOKEN?: string;
  AIRTABLE_TOKEN?: string;
  AIRTABLE_BASE_ID?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
  GOOGLE_CALENDAR_ID?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  /** Must be exactly "true" to allow any model call. Default off. */
  AI_ENABLED?: string;
  MODEL_CALLS_PER_DAY?: string;
  MODEL_TOKENS_PER_MONTH?: string;
  MODEL_TOKENS_LIFETIME?: string;
  AIRTABLE_MONTHLY_CAP?: string;
}

const num = (v: string | undefined): number | undefined => {
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

export function loadConfig(env: AppEnv): Config {
  return Config.parse({
    ...(env.TIMEZONE ? { timeZone: env.TIMEZONE } : {}),
    aiEnabled: env.AI_ENABLED === "true",
    ...(env.OPENAI_MODEL ? { openaiModel: env.OPENAI_MODEL } : {}),
    ...(num(env.MODEL_CALLS_PER_DAY) !== undefined ? { modelCallsPerDay: num(env.MODEL_CALLS_PER_DAY) } : {}),
    ...(num(env.MODEL_TOKENS_PER_MONTH) !== undefined ? { modelTokensPerMonth: num(env.MODEL_TOKENS_PER_MONTH) } : {}),
    ...(num(env.MODEL_TOKENS_LIFETIME) !== undefined ? { modelTokensLifetime: num(env.MODEL_TOKENS_LIFETIME) } : {}),
    ...(num(env.AIRTABLE_MONTHLY_CAP) !== undefined ? { airtableMonthlyCap: num(env.AIRTABLE_MONTHLY_CAP) } : {}),
  });
}

/** Reserve reports true so the app's own reservation is the only one; record() keeps the measured usage. */
class UsageCapture implements Budget {
  requested = false;
  tokens: number | null = null;
  async reserve(): Promise<boolean> {
    return true;
  }
  async record(actual: number | null): Promise<void> {
    this.requested = true;
    this.tokens = actual;
  }
  take(): { requested: boolean; tokens: number | null } {
    const out = { requested: this.requested, tokens: this.tokens };
    this.requested = false;
    this.tokens = null;
    return out;
  }
}

/** Wraps the model extractor so the app can read real token usage after a call and settle its budget once. */
export class MeteredExtractor implements Extractor, UsageReporter {
  private readonly capture = new UsageCapture();
  private readonly inner: ModelExtractor;
  constructor(config: ExtractConfig, apiKey: string | undefined, fetchFn: typeof fetch) {
    this.inner = new ModelExtractor({ config, apiKey, fetch: fetchFn, budget: this.capture });
  }
  extract(msg: InboundMessage, pendingHint?: unknown): Promise<Intent | LocalCommand> {
    return this.inner.extract(msg, pendingHint);
  }
  takeUsage(): { requested: boolean; tokens: number | null } {
    return this.capture.take();
  }
}

/** Airtable call counter on the shared D1 budget table, per UTC month. Atomic: one conditional UPDATE. */
export function d1AirtableCounter(db: AppD1Like, cap: number, now: () => Date = () => new Date()): CallCounter {
  return {
    async reserve() {
      const period = `month:${now().toISOString().slice(0, 7)}`;
      await db.prepare("INSERT OR IGNORE INTO budget (scope, period, used) VALUES ('airtable_calls', ?, 0)").bind(period).run();
      const r = await db
        .prepare("UPDATE budget SET used = used + 1 WHERE scope = 'airtable_calls' AND period = ? AND used + 1 <= ?")
        .bind(period, cap)
        .run();
      return r.meta.changes === 1;
    },
  };
}

export type SendblueSecrets = ConstructorParameters<typeof SendblueMessenger>[0];

function notConfigured(actionId: string, kind: string, name: string): ActionResult {
  return { actionId, kind, status: "failed", detail: `${name} is not configured yet; nothing was sent` };
}

/** Builds app dependencies for one job. Returns the missing secret names when setup is incomplete. */
export function buildDeps(
  env: AppEnv,
  opts: { ownerPhone: string; messenger: SendblueMessenger; fetchFn?: typeof fetch; now?: () => Date },
): { ok: true; deps: AppDeps } | { ok: false; missing: string[] } {
  // Every integration is optional. A missing one is replaced by a stub whose actions fail with a clear
  // "not configured yet" result, so one integration can be tested on its own and nothing is ever faked.
  const now = opts.now ?? (() => new Date());
  // Wrapped on purpose: the bare global fetch throws "Illegal invocation" when called as an object method on Workers.
  const fetchFn = opts.fetchFn ?? (((input, init) => fetch(input, init)) as typeof fetch);
  const config = loadConfig(env);
  const extractConfig = ExtractConfig.parse(config);
  const attio = env.ATTIO_TOKEN ? new AttioClient({ token: env.ATTIO_TOKEN, fetch: fetchFn }) : null;
  const airtable =
    env.AIRTABLE_TOKEN && env.AIRTABLE_BASE_ID
      ? new AirtableClient({
          token: env.AIRTABLE_TOKEN,
          baseId: env.AIRTABLE_BASE_ID,
          fetch: fetchFn,
          callCounter: d1AirtableCounter(env.DB, config.airtableMonthlyCap, now),
        })
      : null;
  const crm: CrmConnector = {
    findPerson: async (q) => {
      if (!attio) throw new Error("Attio is not configured yet");
      return attio.findPerson(q);
    },
    createPerson: async (p) => {
      if (!attio) throw new Error("Attio is not configured yet");
      return attio.createPerson(p);
    },
    appendNote: async (id, n) =>
      attio ? attio.appendNote(id, n) : notConfigured(n.actionId, "attio_note", "Attio"),
    upsertFollowUp: async (f) =>
      airtable ? airtable.upsertFollowUp(f) : notConfigured(f.actionKey, "airtable_upsert", "Airtable"),
  };
  const google =
    env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN && env.GOOGLE_CALENDAR_ID
      ? new GoogleCalendarConnector({
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
          refreshToken: env.GOOGLE_REFRESH_TOKEN,
          calendarId: env.GOOGLE_CALENDAR_ID,
          timeZone: config.timeZone,
          fetch: fetchFn,
        })
      : null;
  const calendar: CalendarConnector = {
    create: async (e) => (google ? google.create(e) : notConfigured(e.eventId, "calendar_create", "Google Calendar")),
    update: async (id, e) => (google ? google.update(id, e) : notConfigured(id, "calendar_update", "Google Calendar")),
  };
  const metered = new MeteredExtractor(extractConfig, env.OPENAI_API_KEY, fetchFn);
  return {
    ok: true,
    deps: {
      messenger: opts.messenger,
      crm,
      calendar,
      extractor: metered,
      budget: new D1Budget(d1Storage(env.DB as never), budgetLimitsFrom(config), config.timeZone, now),
      store: createD1AppStore(env.DB, () => now().toISOString()),
      config,
      ownerSender: opts.ownerPhone,
      clock: { nowIso: () => now().toISOString() },
      newId: () => crypto.randomUUID(),
    },
  };
}
