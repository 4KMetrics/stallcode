import type { APIRoute } from "astro";
import { kvPageKey, renderBoothHtml } from "../lib/render";
import { emit } from "../lib/telemetry";
import { env } from "cloudflare:workers";

function logScan(env: Env, ctx: ExecutionContext, slug: string, ua: string | null): void {
  if (!ctx?.waitUntil) return;
  const uaClass = !ua ? "unknown" : /iphone|ipad|ios/i.test(ua) ? "ios" : /android/i.test(ua) ? "android" : /mobile/i.test(ua) ? "unknown" : "desktop";
  ctx.waitUntil((async () => {
    const page = await env.DB.prepare("SELECT id FROM booth_pages WHERE slug=?").bind(slug).first<{ id: string }>();
    if (!page) return;
    // Still swallow the throw (a failed scan insert must never break serving the page),
    // but turn the blind spot into a queryable event (dashboard panel 7).
    await env.DB.prepare("INSERT INTO scan_events (id,page_id,ua_class,scanned_at) VALUES (?,?,?,?)")
      .bind(crypto.randomUUID(), page.id, uaClass, Date.now()).run()
      .catch((e) => emit(env, ctx, { event_type: "scan_error", outcome: "failed", slug, error: String(e) }));
  })());
}

export const GET: APIRoute = async ({ params, request, locals }) => {
  const runtimeCtx = locals.cfContext;
  const slug = (params.slug ?? "").toLowerCase();
  const ua = request?.headers?.get("user-agent") ?? null;
  const html = await env.KV.get(kvPageKey(slug));
  if (html) {
    logScan(env, runtimeCtx, slug, ua);
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=0, must-revalidate",
      },
    });
  }

  // KV miss — self-heal from D1 (source of truth) for active/read_only pages.
  const page = await env.DB.prepare(
    "SELECT slug, name, tagline, avatar_url, status, theme_accent, theme_bg FROM booth_pages WHERE slug=?"
  ).bind(slug).first<{ slug: string; name: string; tagline: string; avatar_url: string | null; status: string; theme_accent: string | null; theme_bg: string | null }>();
  if (page && (page.status === "active" || page.status === "read_only")) {
    const linkRows = await env.DB.prepare("SELECT payload FROM link_blocks WHERE page_id=(SELECT id FROM booth_pages WHERE slug=?) ORDER BY position").bind(slug).all();
    const links = linkRows.results.map((r) => JSON.parse((r as { payload: string }).payload));
    const rendered = renderBoothHtml({ slug: page.slug, name: page.name, tagline: page.tagline, avatarUrl: page.avatar_url, links, status: "active", themeAccent: page.theme_accent, themeBg: page.theme_bg });
    // Repopulate cache best-effort. KV rejects >1 write/sec to the same key, so during a
    // concurrent KV-miss stampede the second put rejects — swallow it so the rejection can
    // never escape the handler and 500 the page we already rendered in-hand.
    await env.KV.put(kvPageKey(slug), rendered).catch(() => {});
    logScan(env, runtimeCtx, slug, ua);
    return new Response(rendered, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=0, must-revalidate",
      },
    });
  }
  // else fall through to the existing 404 offline stub

  return new Response(
    "<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body><p>This booth page is currently offline.</p></body></html>",
    { status: 404, headers: { "content-type": "text/html; charset=utf-8" } }
  );
};
