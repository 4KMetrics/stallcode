import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { resolveSession, readSessionCookie } from "../../lib/auth";
import { selectUserPageId } from "../../lib/page-select";
import { ipLimited } from "../../lib/rate-limit";
import { firstWebsiteLink, suggestThemeFromSite } from "../../lib/theme-from-site";
import type { BoothLink } from "../../lib/render";

// On-demand "Match my website" for EXISTING booths (approved card 2026-07-19).
// Same harvest as provision-time auto-theme (theme-from-site.ts) but owner-
// triggered from the dashboard: fills the Appearance controls with a
// suggestion — never saves. Owner-only + ipLimited: this endpoint causes an
// outbound fetch (docs/cost-bounds.md), so it must never be an open proxy.
export const GET: APIRoute = async ({ request }) => {
  const raw = readSessionCookie(request);
  const session = raw ? await resolveSession(env, raw) : null;
  if (!session) return json({ error: "unauthorized" }, 401);

  const requested = new URL(request.url).searchParams.get("b");
  const pageId = await selectUserPageId(env.DB, session.userId, requested);
  if (!pageId) return json({ error: "no page" }, 404);

  const linkRows = await env.DB.prepare("SELECT payload FROM link_blocks WHERE page_id=? ORDER BY position")
    .bind(pageId).all<{ payload: string }>();
  const links: BoothLink[] = linkRows.results.map((r) => JSON.parse(r.payload));
  const site = firstWebsiteLink(links);
  if (!site) return json({ found: false, reason: "no_website" }, 200);

  if (await ipLimited(env, request, "theme_suggest", 30, 3600)) {
    return json({ error: "too many tries — wait a bit" }, 429);
  }

  const t = await suggestThemeFromSite(site);
  if (!t) return json({ found: false, reason: "no_confident_palette" }, 200);
  return json({ found: true, accent: t.accent, bg: t.bg }, 200);
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
