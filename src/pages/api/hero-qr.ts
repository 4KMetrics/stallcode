import type { APIRoute } from "astro";
import { renderHeroQrPng } from "../../lib/qr-hero";
import { canonicalCacheKey, cacheMatch, cachePut } from "../../lib/edge-cache";
import { ipLimited } from "../../lib/rate-limit";
import { env } from "cloudflare:workers";

export const prerender = false;

// The landing hero QR — a REAL StallCode pointing at the live example booth,
// rendered through the same rasterize path the decode-gate tests verify.
// Deterministic per theme, so edge-cache the whole response (same rationale
// as /api/qr: rasterize is the expensive CPU step).
export const GET: APIRoute = async ({ url, request, locals }) => {
  const theme = url.searchParams.get("theme") === "light" ? "light" : "dark";

  // Version the cache key so the cutover cannot reuse pre-migration pixels.
  const cacheUrl = new URL(url);
  cacheUrl.searchParams.set("domain", "stallco-v1");
  const key = canonicalCacheKey(cacheUrl, ["domain", "theme"], request);
  const hit = await cacheMatch(key);
  if (hit) return hit;

  if (await ipLimited(env, request, "hero_qr", 120)) {
    return new Response("too many requests — try again soon", { status: 429, headers: { "cache-control": "no-store" } });
  }

  const png = renderHeroQrPng(theme);
  const res = new Response(new Uint8Array(png), {
    headers: {
      "content-type": "image/png",
      "cache-control": "public, max-age=86400",
    },
  });
  await cachePut(key, res, locals.cfContext);
  return res;
};
