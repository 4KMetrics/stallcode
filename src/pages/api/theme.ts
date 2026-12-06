import type { APIRoute } from "astro";
import { resolveSession, readSessionCookie } from "../../lib/auth";
import { selectUserPageId } from "../../lib/page-select";
import { kvPageKey, renderBoothHtml, isValidThemeAccent, isValidThemeBg, type BoothLink } from "../../lib/render";
import { emit } from "../../lib/telemetry";
import { env } from "cloudflare:workers";

// Phase-1 booth theming save. Follows the links.ts contract: session via
// readSessionCookie, booth scoped by ?b and re-validated as owned, active-only,
// then UPDATE + KV re-render + edge purge. Kept as its own tiny endpoint so the
// links save path stays untouched.
export const POST: APIRoute = async ({ request, locals }) => {
  const raw = readSessionCookie(request);
  const session = raw ? await resolveSession(env, raw) : null;
  if (!session) return json({ error: "unauthorized" }, 401);

  let body: { accent?: unknown; bg?: unknown };
  try { body = await request.json() as { accent?: unknown; bg?: unknown }; }
  catch { return json({ error: "invalid request" }, 400); }

  // SECURITY: validate BEFORE anything can reach a stylesheet. accent must be an
  // exact #rrggbb hex; bg must be in the light|dark allowlist. null/absent clears
  // that field back to the default theme. Anything else is rejected outright — a
  // crafted value never gets stored, and render.ts re-validates as a second net.
  const accent = body.accent == null ? null : isValidThemeAccent(body.accent) ? body.accent : undefined;
  const bg = body.bg == null ? null : isValidThemeBg(body.bg) ? body.bg : undefined;
  if (accent === undefined) return json({ error: "accent must be a #rrggbb hex color" }, 400);
  if (bg === undefined) return json({ error: "bg must be 'light' or 'dark'" }, 400);

  // Scope to the booth the dashboard is editing (?b=), validated as owned — never
  // the client id blindly. No/foreign ?b falls back to the owner's default booth.
  const requested = new URL(request.url).searchParams.get("b");
  const pageId = await selectUserPageId(env.DB, session.userId, requested);
  const page = pageId
    ? await env.DB.prepare("SELECT id, slug, name, tagline, avatar_url, status FROM booth_pages WHERE id=?")
        .bind(pageId).first<{ id: string; slug: string; name: string; tagline: string; avatar_url: string | null; status: string }>()
    : null;
  if (!page) return json({ error: "no page" }, 404);
  if (page.status !== "active") return json({ error: "page not editable" }, 403);

  await env.DB.prepare("UPDATE booth_pages SET theme_accent=?, theme_bg=?, updated_at=? WHERE id=?")
    .bind(accent, bg, Date.now(), page.id).run();

  // Re-render the KV blob from the page's CURRENT links (load them — a theme-only
  // save must not drop the vendor's links from the cached HTML).
  const linkRows = await env.DB.prepare("SELECT payload FROM link_blocks WHERE page_id=? ORDER BY position")
    .bind(page.id).all<{ payload: string }>();
  const links: BoothLink[] = linkRows.results.map((r) => JSON.parse(r.payload));
  const rendered = renderBoothHtml({
    slug: page.slug, name: page.name, tagline: page.tagline,
    avatarUrl: page.avatar_url, links, status: "active",
    themeAccent: accent, themeBg: bg,
  });

  try {
    await env.KV.put(kvPageKey(page.slug), rendered);
  } catch (e) {
    // D1 (source of truth) committed; KV is a 1h-TTL self-healing cache, so a blip
    // isn't a total failure — log + retry in the background rather than lie to the vendor.
    emit(env, locals.cfContext, { event_type: "kv_write_error", outcome: "failed", slug: page.slug, error: String(e) });
    locals.cfContext.waitUntil(env.KV.put(kvPageKey(page.slug), rendered).catch(() => {}));
  }
  locals.cfContext.waitUntil(purgeCache(env, page.slug, locals.cfContext));

  return json({ ok: true }, 200);
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// ponytail: same purge dance as links.ts. Not extracted to a shared helper because
// that means editing links.ts (in-flight on sibling branches) — inline the ~12 lines
// instead. Fold into one util when a third caller needs it.
async function purgeCache(env: Env, slug: string, ctx: ExecutionContext): Promise<void> {
  const url = `${env.PUBLIC_SITE_URL}/${slug}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/purge_cache`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.CF_API_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ files: [url] }),
    }).catch(() => null);
    if (res?.ok) return;
    await new Promise((r) => setTimeout(r, 100 * Math.pow(3, attempt)));
  }
  emit(env, ctx, { event_type: "purge_error", outcome: "failed", slug });
}
