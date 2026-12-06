import type { APIRoute } from "astro";
import { renderBoothHtml } from "../lib/render";
import { canonicalCacheKey, cacheMatch, cachePut } from "../lib/edge-cache";

export const prerender = false;

// A real, always-live sample booth page rendered by the SAME code a paying vendor
// gets — so "See a live example" on the landing page is the genuine article, not a
// mockup. Linked from index.astro; needs no DB row or subscription.
export const GET: APIRoute = async ({ request, locals }) => {
  // Deterministic per deploy — edge-cache it (1h) instead of paying a render
  // per hit; the EMPTY allowlist also strips junk params from the key.
  const key = canonicalCacheKey(new URL(request?.url ?? "https://stallco.de/example"), [], request);
  const hit = await cacheMatch(key);
  if (hit) return hit;
  const res = new Response(
    renderBoothHtml({
      slug: "example",
      name: "Jane's Honey & Wax",
      tagline: "Raw local honey · Beeswax candles · Stall 14, Riverside Market (sample page)",
      avatarUrl: null,
      // Jane is fictional, so her links can't go anywhere real. Sample links are
      // inert ("#" via safeHref) rather than pointing at example.com's dead end;
      // the last link converts the curious into the builder.
      // Three tap-network blocks show the flagship Pay Card at its best: the
      // official wordmark buttons stacked (founder direction 2026-07-18 — the
      // demo leads with the hip tap stack; no emoji in titles per brand.md).
      links: [
        { title: "Order for weekend pickup (sample link)", url: "#" },
        { type: "venmo", handle: "JanesHoney" },
        { type: "cashapp", handle: "JanesHoney" },
        { type: "paypal", handle: "janeshoney" },
        { title: "Where I'll be this week (sample link)", url: "#" },
        { title: "Follow on Instagram", url: "https://www.instagram.com/" },
        { title: "Find us on Facebook", url: "https://www.facebook.com/" },
        { title: "Watch on TikTok", url: "https://www.tiktok.com/" },
        { title: "→ Build a page like this for your stall", url: "https://stallco.de/new" },
      ],
      status: "active",
    }),
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300, s-maxage=3600" } }
  );
  await cachePut(key, res, locals?.cfContext);
  return res;
};
