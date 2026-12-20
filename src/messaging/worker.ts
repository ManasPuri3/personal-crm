import { loadMessagingConfig, type MessagingEnvBindings } from "./config";
import { D1Store } from "./d1-store";
import { processInbound } from "./consumer";
import { handleSendblueWebhook } from "./ingress";
import type { InboundJob, JobQueue } from "./ports";
import { SendblueMessenger } from "./sendblue-reply";

/** Public path to register as the Sendblue `receive` webhook URL. */
export const SENDBLUE_WEBHOOK_PATH = "/webhooks/sendblue";

export interface Env extends MessagingEnvBindings {
  DB: D1Database;
  INBOUND_QUEUE: Queue<InboundJob>;
  /** Optional: IANA timezone for later stages. Not used by messaging. */
  TIMEZONE?: string;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

/**
 * Worker entry. `fetch` only verifies, dedupes, and enqueues. `queue` performs the work.
 * Route and orchestration for non-ping jobs are not wired here yet (see docs/messaging.md, known gaps).
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== SENDBLUE_WEBHOOK_PATH) return json(404, { status: "ERROR", outcome: "not_found" });

    const loaded = loadMessagingConfig(env);
    if (!loaded.ok) {
      // Fail closed. Log names only, never values.
      console.log(JSON.stringify({ event: "config_missing", names: loaded.missing }));
      return json(500, { status: "ERROR", outcome: "misconfigured" });
    }
    const queue: JobQueue = {
      send: async (job) => {
        await env.INBOUND_QUEUE.send(job);
      },
    };
    return handleSendblueWebhook(request, {
      ownerPhone: loaded.config.ownerPhone,
      sharedLine: loaded.config.sharedLine,
      webhookSecret: loaded.config.webhookSecret,
      receipts: new D1Store(env.DB as unknown as ConstructorParameters<typeof D1Store>[0]),
      queue,
    });
  },

  async queue(batch: MessageBatch<InboundJob>, env: Env): Promise<void> {
    const loaded = loadMessagingConfig(env);
    if (!loaded.ok) {
      // Retry rather than ack so nothing is lost while configuration is fixed.
      for (const message of batch.messages) message.retry();
      return;
    }
    const store = new D1Store(env.DB as unknown as ConstructorParameters<typeof D1Store>[0]);
    const messenger = new SendblueMessenger({
      apiKey: loaded.config.sendblueApiKey,
      apiSecret: loaded.config.sendblueApiSecret,
      sharedLine: loaded.config.sharedLine,
      ownerPhone: loaded.config.ownerPhone,
    });
    for (const message of batch.messages) {
      try {
        const outcome = await processInbound(message.body, {
          ownerPhone: loaded.config.ownerPhone,
          owner: `worker:${message.id}`,
          receipts: store,
          actions: store,
          messenger,
        });
        if (outcome === "retry") message.retry();
        else message.ack();
      } catch {
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<Env, InboundJob>;
