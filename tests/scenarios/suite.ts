import { describe } from "vitest";
import { notWired, type HandleInbound } from "./harness";

/** Registers a suite that is skipped (with a visible TODO) until the app entry point exists. */
export function appSuite(name: string, app: HandleInbound | null, body: (run: HandleInbound) => void): void {
  describe.skipIf(app === null)(app ? name : `${name} [TODO: needs src/app handleInbound]`, () => {
    body(app ?? notWired);
  });
}
