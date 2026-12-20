import type { Intent } from "../contracts";

/** Deterministic templates. No model is involved in producing these replies. */
export const TYPED_COMMANDS_HELP = [
  "ping, yes, cancel, or a number to choose",
  "event Title | 2027-01-07 | 19:00 | 90m | Place",
  "note Name | What happened | follow-up=Task | due=2027-01-08",
].join("\n");

/** One-line command summary used in clarify questions for malformed typed input. */
export const FALLBACK_HELP_LINE =
  "Use: event Title | YYYY-MM-DD | HH:MM | 90m | Place  or  note Name | Text | follow-up=Task | due=YYYY-MM-DD";

export const FALLBACK = {
  unavailable: `AI parsing is unavailable right now. Typed commands still work:\n${TYPED_COMMANDS_HELP}`,
  unclear: `I could not read that. Try a typed command:\n${TYPED_COMMANDS_HELP}`,
  tooLong: `That message is over 1500 characters. Shorten it or use a typed command:\n${TYPED_COMMANDS_HELP}`,
} as const;

export function clarify(question: string): Intent {
  return { type: "clarify", question };
}
