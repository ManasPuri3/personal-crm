import { z } from "zod";
import { Config } from "../contracts";

/**
 * Extraction-specific settings layered on the shared Config.
 * The shared contract has no model-name field, so it lives here.
 * The API key is a secret and is passed separately, never through this schema.
 */
export const ExtractConfig = Config.extend({
  openaiModel: z.string().min(1).default("gpt-6-luna"),
  openaiBaseUrl: z.string().url().default("https://api.openai.com/v1"),
  openaiTimeoutMs: z.number().int().positive().default(15000),
});
export type ExtractConfig = z.infer<typeof ExtractConfig>;

/** Hard limits from the PRD spending rules. Not configurable. */
export const LIMITS = {
  maxInboundChars: 1500,
  maxOutputTokens: 200,
} as const;
