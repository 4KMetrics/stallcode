import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { isSafeLinkUrl } from "../../../lib/render";
import { ipLimited } from "../../../lib/rate-limit";
import { suggestThemeFromSite, darkenForContrast, HARVESTED_LIGHT } from "../../../lib/theme-from-site";

// "My brand" (plan-feat-look-step.md Task 4): unlike /api/theme-suggest (dashboard,
// authenticated, harvests an EXISTING booth's saved link), this harvests the
// DESTINATION url a one-shot buyer just typed — no account, no booth, so it must be
// PUBLIC. That makes it an open-ended outbound-fetch trigger (docs/cost-bounds.md),
// hence the tighter ipLimited cap (10/h vs the dashboard's 30/h) on top of
// suggestThemeFromSite's own byte/time caps.
export const GET: APIRoute = async ({ request }) => {
  const target = (new URL(request.url).searchParams.get("url") ?? "").trim();
  if (!isSafeLinkUrl(target)) return json({ error: "invalid url" }, 400);

  if (await ipLimited(env, request, "oneshot_theme", 10, 3600)) {
    return json({ error: "too many tries — wait a bit" }, 429);
  }

  const t = await suggestThemeFromSite(target);
  if (!t) return json({ found: false }, 200);

  // The QR's light side is always near-white paper, never the site's own
  // background — only the dark side is derived (and darkened until it clears the
  // print-QR contrast floor, stricter than the decorative accent this was harvested
  // for). hostname is used purely for the tile's "from <hostname>" caption.
  const dark = darkenForContrast(t.accent, HARVESTED_LIGHT);
  let hostname: string;
  try {
    hostname = new URL(target).hostname;
  } catch {
    return json({ found: false }, 200); // unreachable given isSafeLinkUrl, but never throw on this path
  }
  return json({ found: true, dark, light: HARVESTED_LIGHT, hostname }, 200);
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
