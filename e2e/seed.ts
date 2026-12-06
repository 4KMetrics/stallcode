import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Seed helpers for the authenticated dashboard e2e. The 205 vitest tests hit D1
// server-side but never render /app in a browser, so a client-JS regression
// (BUG 1: one null-ref killing every handler) shipped clean. This seeds a real
// session + booths into the SAME local D1 the webServer serves, then mints the
// signed cookie so Playwright loads /app as a signed-in vendor.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Must match dist/server/.dev.vars (mirrors the CI e2e job's dummy secrets), so
// the cookie we mint verifies against the running Worker's SESSION_HMAC_SECRET.
const SECRET = "ci-dummy-not-a-real-secret";
const enc = new TextEncoder();

// Run SQL against the local (miniflare) D1 that `migrate:local` created and that
// `wrangler dev --persist-to .wrangler/state` serves. execFile (no shell) so the
// JSON payloads' quotes pass through literally.
export function d1(sql: string): void {
  execFileSync(
    "npx",
    ["wrangler", "d1", "execute", "qr_db", "--local", "--command", sql],
    { cwd: REPO_ROOT, stdio: "pipe" }
  );
}

// Mirror lib/auth.createSession exactly (V2 5-part signed cookie) using Node's
// Web Crypto so the test never imports cloudflare:workers.
export async function mintSession(
  userId: string,
  epoch = 0,
  kind: "verified" | "provisional" = "verified",
  ttlMs = 3600_000
): Promise<string> {
  const expiry = Date.now() + ttlMs;
  const payload = `${userId}.${epoch}.${expiry}.${kind}`;
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${payload}.${hex}`;
}
