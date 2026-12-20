/**
 * Constant-time secret comparison for webhook verification.
 * Both sides are hashed first so the comparison runs over fixed-length digests
 * and does not leak the expected secret's length through timing.
 */
export async function secretsMatch(provided: string | null | undefined, expected: string): Promise<boolean> {
  if (typeof provided !== "string" || provided.length === 0 || expected.length === 0) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * Header that carries the webhook secret. UNVERIFIED: Sendblue docs state the secret is
 * "included in the webhook request headers" but do not name the header in the pages we could read.
 * Confirm with a test delivery before relying on it (see docs/messaging.md).
 */
export const SENDBLUE_SECRET_HEADER = "sb-signing-secret";
