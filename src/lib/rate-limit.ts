import { hashToken } from "./auth";

// Fixed-window counter in D1. One upsert reads, decides and counts atomically,
// so parallel requests cannot all see the same count and slip past the cap
// (the KV get-then-put this replaced let 20 of 20 through a cap of 3). A key
// that has hit its cap takes no further writes until the window ends.
// FAIL-OPEN — a D1 hiccup must never block a real customer.
export async function limited(
  env: { DB: D1Database },
  key: string,
  cap: number,
  ttlSec = 3600
): Promise<boolean> {
  if (cap <= 0) return true;
  const now = Date.now();
  try {
    const counted = await env.DB.prepare(
      `INSERT INTO rate_limits (key, count, expires_at) VALUES (?1, 1, ?2)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate_limits.expires_at <= ?3 THEN 1 ELSE rate_limits.count + 1 END,
         expires_at = CASE WHEN rate_limits.expires_at <= ?3 THEN ?2 ELSE rate_limits.expires_at END
       WHERE rate_limits.expires_at <= ?3 OR rate_limits.count < ?4
       RETURNING count`
    ).bind(key, now + ttlSec * 1000, now, cap).first();
    return counted === null; // no row came back: the cap was already reached
  } catch {
    return false;
  }
}

// Per-IP limiter over `limited`: keys on a hash (no raw-IP PII at rest). Call
// it AFTER an edge-cache check so cached hits never pay the D1 write
// (docs/cost-bounds.md). No IP header (tests, internal calls) is never limited.
export async function ipLimited(
  env: { DB: D1Database },
  request: Request | undefined,
  name: string,
  cap: number,
  ttlSec = 3600
): Promise<boolean> {
  const ip = request?.headers.get("CF-Connecting-IP");
  if (!ip) return false;
  return limited(env, `${name}_rl:${await hashToken(ip)}`, cap, ttlSec);
}
