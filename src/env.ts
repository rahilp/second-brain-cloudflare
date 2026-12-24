// Bindings come from the generated Cloudflare.Env (see `wrangler types`);
// VECTORIZE_GRACE_MS is widened from its generated literal default so tests
// and per-deploy vars can override it.
export interface Env extends Omit<Cloudflare.Env, "VECTORIZE_GRACE_MS" | "AUTH_RATE_LIMITER"> {
  VECTORIZE_GRACE_MS?: string;
  /** Optional: a Worker deployed without the `ratelimits` binding still runs. */
  AUTH_RATE_LIMITER?: RateLimit;
}

// Worker version, echoed by GET /health and by MCP initialize (`serverInfo.version`).
// The desktop app compares this against the version it bundles to offer a one-click
// "update your Second Brain", and the app version files carry this same number.
// Bump (semver) when the Worker changes; see installer/README "Worker versioning".
export const SB_VERSION = "4.2.5";
