// Custom Worker entry. @astrojs/cloudflare v13 (built on @cloudflare/vite-plugin)
// defaults the wrangler `main` to its own server entrypoint; we override
// `main = "src/worker.ts"` in wrangler.toml so we can add a native Cron Triggers
// `scheduled()` handler alongside Astro's `fetch`. Scheduling now runs INSIDE
// Cloudflare — no HTTP, no edge bot-challenge, no CRON_SECRET. The /api/cron/[job]
// HTTP endpoints remain as the manual/ops trigger path.
//
// The fetch wrapper also owns security response headers that would otherwise live
// in Astro middleware — which is broken under this custom entry (any src/middleware.ts
// makes Astro component pages render "[object Object]"; endpoints are unaffected):
// CSP / clickjacking / MIME-sniff / TLS-downgrade defenses the live audit (#89)
// flagged as missing.
import astro from "@astrojs/cloudflare/entrypoints/server";
import { runScheduled } from "./lib/jobs/run";

// CSP for the StallCode origin: our own inline scripts/styles, Google Fonts,
// and the Cloudflare Web Analytics beacon; everything else denied. All browser
// fetches go to /api/* (self); the api.cloudflare.com purge call is server-side.
// Booth pages additionally carry their own stricter meta CSP
// (script-src 'none'); browsers enforce the intersection — defense-in-depth.
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  // blob: — the look-step heroes fetch their render (for status-driven badges)
  // then display it via URL.createObjectURL; blob: URLs are same-document
  // objects, not remote fetches. Founder-caught 2026-07-19: without this the
  // fetch succeeds (badge ✓) while the image render is CSP-blocked.
  "img-src 'self' data: blob:",
  "connect-src 'self' https://cloudflareinsights.com",
  // 'self' (not 'none'): the landing hero frames /example on our own origin.
  // Cross-origin framing stays blocked (clickjacking posture unchanged).
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self' https://checkout.stripe.com",
].join("; ");

export default {
  async fetch(req: Request, env: Env, ctx: unknown): Promise<Response> {
    // @ts-expect-error — astro's fetch types its env/ctx params internally
    const res: Response = await astro.fetch(req, env, ctx);
    const out = new Response(res.body, res); // worker responses can be header-immutable
    const h = out.headers;
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Referrer-Policy", "strict-origin-when-cross-origin");
    h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    if ((h.get("content-type") ?? "").includes("text/html")) {
      h.set("X-Frame-Options", "SAMEORIGIN"); // hero frames /example; see APP_CSP note
      if (!h.has("content-security-policy")) h.set("Content-Security-Policy", APP_CSP);
    }
    return out;
  },
  scheduled: runScheduled,
};
