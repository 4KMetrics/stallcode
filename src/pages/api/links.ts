import type { APIRoute } from "astro";
import { resolveSession, readSessionCookie } from "../../lib/auth";
import { isUniqueViolation } from "../../lib/d1";
import { selectUserPageId } from "../../lib/page-select";
import { validateLinkBlocks, kvPageKey, renderBoothHtml, type BoothLink } from "../../lib/render";
import { emit } from "../../lib/telemetry";
import { env } from "cloudflare:workers";

export const POST: APIRoute = async ({ request, locals }) => {
  const raw = readSessionCookie(request);
  const session = raw ? await resolveSession(env, raw) : null;
  if (!session) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });

  let body: { links?: BoothLink[] };
  try { body = await request.json() as { links?: BoothLink[] }; }
  catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400 }); }
  const rawLinks = (Array.isArray(body.links) ? body.links : []).slice(0, 10); // up to 10 link blocks
  // Trust boundary: the browser UI guarantees shape, a crafted request does not.
  // Validate (and normalize) before the DB batch so a non-string title or a bad
  // payment handle can't commit garbage that later 500s renderBoothHtml. Payment
  // blocks are stored as {type,handle}; the public URL is built at render time.
  const validated = validateLinkBlocks(rawLinks, "strict");
  if (validated.error) {
    return new Response(JSON.stringify({ error: validated.error }), { status: 400 });
  }
  const links = validated.blocks;

  // Save targets the booth the dashboard is editing (?b=), validated as owned by
  // this user — never the client-supplied id blindly, or a crafted request could
  // rewrite someone else's page. No/foreign ?b falls back to the default booth.
  // The select also carries the fair-use counters (0014) for the cap check below.
  const requested = new URL(request.url).searchParams.get("b");
  const pageId = await selectUserPageId(env.DB, session.userId, requested);
  const page = pageId
    ? await env.DB.prepare(
        "SELECT id, slug, name, tagline, avatar_url, status, edit_count, edit_month, theme_accent, theme_bg FROM booth_pages WHERE id=?"
      ).bind(pageId).first<{ id: string; slug: string; name: string; tagline: string; avatar_url: string | null; status: string; edit_count: number; edit_month: string | null; theme_accent: string | null; theme_bg: string | null }>()
    : null;
  if (!page) return new Response(JSON.stringify({ error: "no page" }), { status: 404 });
  if (page.status !== "active") return new Response(JSON.stringify({ error: "page not editable" }), { status: 403 });

  // Fair-use edit cap (0014): 30 saves per page per UTC calendar month. A stale
  // edit_month means the counter has rolled over, so the cap only bites within
  // the current month; the atomic CASE in the batch below both resets and
  // increments in one statement. ponytail: the read here + CASE write is not a
  // hard lock — two concurrent saves at count 29 could both pass and reach 31.
  // Acceptable for a generous fair-use limit; add a per-page lock only if a
  // farm ever scripts parallel saves to squeeze past it.
  const monthKey = new Date().toISOString().slice(0, 7); // UTC YYYY-MM
  if (page.edit_month === monthKey && page.edit_count >= 30) {
    emit(env, locals.cfContext, { event_type: "edit_cap_hit", outcome: "rejected", page_id: page.id, slug: page.slug, month: monthKey });
    return new Response(JSON.stringify({
      error: "edit_cap",
      message: "You've hit this month's fair-use edit limit. Email contact@stallco.de if you legitimately need more.",
    }), { status: 429 });
  }

  const now = Date.now();
  const stmts = [
    env.DB.prepare("DELETE FROM link_blocks WHERE page_id=?").bind(page.id),
    ...links.map((l, i) =>
      env.DB.prepare("INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)")
        .bind(crypto.randomUUID(), page.id, l.type ?? "link", i, JSON.stringify(l), now)
    ),
    // Atomically bump the fair-use counter in the same batch as the save: reset
    // to 1 on a new/first month, otherwise +1. No read-then-write of the count.
    env.DB.prepare(
      "UPDATE booth_pages SET updated_at=?, edit_count = CASE WHEN edit_month=? THEN edit_count+1 ELSE 1 END, edit_month=? WHERE id=?"
    ).bind(now, monthKey, monthKey, page.id),
  ];
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    if (isUniqueViolation(e)) {
      return Response.json({
        error: "contact_conflict",
        message: "This booth changed. Reload and try again.",
      }, { status: 409 });
    }
    throw e;
  }

  // Rewrite the KV render blob, then purge the edge cache (fire-and-forget).
  const rendered = renderBoothHtml({
    slug: page.slug, name: page.name, tagline: page.tagline,
    avatarUrl: page.avatar_url, links, status: "active",
    // Carry the stored theme through so a link edit doesn't strip a themed page.
    themeAccent: page.theme_accent, themeBg: page.theme_bg,
  });
  try {
    await env.KV.put(kvPageKey(page.slug), rendered);
  } catch (e) {
    // D1 (source of truth) already committed. KV is a 1h-TTL cache with
    // self-heal-on-miss ([slug].ts), so a KV blip is NOT a total save failure —
    // don't lie to the vendor. Log it and retry in the background.
    emit(env, locals.cfContext, { event_type: "kv_write_error", outcome: "failed", slug: page.slug, error: String(e) });
    locals.cfContext.waitUntil(env.KV.put(kvPageKey(page.slug), rendered).catch(() => {}));
  }
  locals.cfContext.waitUntil(purgeCache(env, page.slug, locals.cfContext));

  return Response.json({ ok: true });
};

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
  // Exhausted retries (bad/missing CF_API_TOKEN or CF_ZONE_ID) → edge serves
  // stale for up to 1h. Surface it instead of failing silently forever.
  emit(env, ctx, { event_type: "purge_error", outcome: "failed", slug });
}
