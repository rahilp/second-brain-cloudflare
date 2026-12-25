import type { Env } from "../env";

/**
 * The value `.dev.vars.example` shipped with through 4.2.5. Cloudflare's Deploy
 * button offers that file's values in its setup form, so a brain could go live
 * on a password anyone can read on GitHub.
 */
export const EXAMPLE_PASSWORD = "your_memorable_token_here";

export const PASSWORD_NOT_SET_MESSAGE =
  "This Second Brain has no password of its own yet, so it can't be opened. In the Cloudflare dashboard, " +
  "open this Worker's Settings, then Variables and Secrets, set AUTH_TOKEN to a password you choose, and deploy.";

/**
 * The owner's password, or null when none was chosen. Compare a presented
 * credential against this, never against env.AUTH_TOKEN directly.
 */
export function ownerPassword(env: Env): string | null {
  const value = env.AUTH_TOKEN;
  if (!value?.trim() || value.trim() === EXAMPLE_PASSWORD) return null;
  return value;
}
