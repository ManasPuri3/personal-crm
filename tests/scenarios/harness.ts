/**
 * Thin entry-point contract for scenario tests.
 *
 * The lead implements `handleInbound` in src/app (exported from src/app/index.ts). It takes the
 * injected dependencies and one normalized inbound message, performs all work (local commands,
 * optional single model call, connector writes, replies via messenger), and resolves when the
 * message is finished. Scenarios observe only side effects on the mocks, so the internals are free.
 *
 * Until that module exists, `loadHandleInbound()` returns null and every scenario that needs it is
 * registered as skipped with a visible TODO. The mock self-tests (mocks.test.ts) always run.
 */
import type {
  ActionResult,
  Budget,
  CalendarConnector,
  Config,
  CrmConnector,
  Extractor,
  InboundMessage,
  Messenger,
  PendingAction,
} from "../../src/contracts";
import type { World } from "../../demo/mocks";

import type { AppDeps, HandleInbound } from "../../src/app/types";
export type { ActionRecord, EventRecord, AppStore, AppDeps, HandleOutcome, HandleInbound } from "../../src/app/types";

/** Module path the lead must export `handleInbound` from. Typed as string so tsc does not require it to exist. */
export const APP_ENTRY: string = "../../src/app/index";

export async function loadHandleInbound(): Promise<HandleInbound | null> {
  try {
    const mod = (await import(/* @vite-ignore */ APP_ENTRY)) as { handleInbound?: unknown };
    return typeof mod.handleInbound === "function" ? (mod.handleInbound as HandleInbound) : null;
  } catch {
    return null;
  }
}

export const notWired: HandleInbound = async () => {
  throw new Error("TODO: src/app handleInbound is not wired on this branch");
};

/** Views a mock world as the app's dependency bag. The compile-time check here catches contract drift. */
export function deps(w: World): AppDeps {
  return w;
}

export function sentTexts(w: World): string[] {
  return w.messenger.sent.map((m) => m.text);
}
