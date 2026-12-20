/**
 * Local-only OAuth consent helper. Not imported by the Worker.
 *
 *   npx tsx src/calendar/consent-cli.ts url
 *     Prints a consent URL. Open it, approve with the calendar-owning Google account,
 *     then copy the `code` query parameter from the redirect URL.
 *
 *   npx tsx src/calendar/consent-cli.ts exchange <code>
 *     Prints the refresh token once to this terminal. Store it with
 *     `wrangler secret put GOOGLE_REFRESH_TOKEN`. Do not paste it into chat or commit it.
 *
 * Reads GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (exchange only), and
 * GOOGLE_OAUTH_REDIRECT_URI from the environment. Nothing is written to disk.
 */
import { buildConsentUrl, exchangeAuthCode } from "./consent";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} in the environment before running the consent helper.`);
  return value;
}

async function main(argv: string[]): Promise<void> {
  const [command, code] = argv;
  const clientId = requireEnv("GOOGLE_CLIENT_ID");
  const redirectUri = requireEnv("GOOGLE_OAUTH_REDIRECT_URI");

  if (command === "url") {
    const state = crypto.randomUUID();
    console.log(buildConsentUrl({ clientId, redirectUri, state }));
    console.log(`state (for your records; this manual flow does not verify it): ${state}`);
    return;
  }

  if (command === "exchange") {
    if (!code) throw new Error("Usage: consent-cli.ts exchange <code>");
    const clientSecret = requireEnv("GOOGLE_CLIENT_SECRET");
    const result = await exchangeAuthCode({ clientId, clientSecret, redirectUri, code });
    console.log(result.refreshToken);
    return;
  }

  throw new Error("Usage: consent-cli.ts url | exchange <code>");
}

main(process.argv.slice(2)).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : "consent helper failed");
  process.exitCode = 1;
});
