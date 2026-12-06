import type { APIRoute } from "astro";
import { resolveSession, readSessionCookie } from "../../lib/auth";
import { selectUserPageId } from "../../lib/page-select";
import { targetUrl } from "../../lib/qr";
import { validateQrLook } from "../../lib/qr-look";
import { canonicalCacheKey, cacheDelete } from "../../lib/edge-cache";
import { env } from "cloudflare:workers";

// Dashboard "Your look" save (plan-feat-look-step.md Task 5) — the 4-tile chooser's
// Save button. Follows theme.ts's exact contract: session via readSessionCookie,
// booth scoped by ?b= and re-validated as owned, active-only, then UPDATE + purge.
// No KV re-render (unlike theme.ts): the booth's rendered HTML never embeds the QR
// image (verified — render.ts has no /api/qr reference), so the QR look changing
// can never make the cached page stale. Only the QR image cache needs purging.
export const POST: APIRoute = async ({ request, locals }) => {
  const raw = readSessionCookie(request);
  const session = raw ? await resolveSession(env, raw) : null;
  if (!session) return json({ error: "unauthorized" }, 401);

  let body: { style?: unknown; dark?: unknown; light?: unknown; logoKey?: unknown };
  try { body = (await request.json()) as typeof body; }
  catch { return json({ error: "invalid request" }, 400); }

  const requested = new URL(request.url).searchParams.get("b");
  const pageId = await selectUserPageId(env.DB, session.userId, requested);
  const page = pageId
    ? await env.DB.prepare("SELECT id, slug, status FROM booth_pages WHERE id=?")
        .bind(pageId).first<{ id: string; slug: string; status: string }>()
    : null;
  if (!page) return json({ error: "no page" }, 404);
  if (page.status !== "active") return json({ error: "page not editable" }, 403);
  if (!env.PUBLIC_SITE_URL) return json({ error: "server misconfigured" }, 500);

  // Same founder-invariant gate /api/publish uses (lib/qr-look.ts, mirroring
  // /api/oneshot/checkout.ts) — a booth can never SAVE an unscannable look either.
  const look = await validateQrLook(env, targetUrl(env.PUBLIC_SITE_URL, page.slug), body);
  if (!look.ok) return json({ error: look.error }, 400);

  await env.DB.prepare("UPDATE booth_pages SET qr_style=?, qr_dark=?, qr_light=?, qr_logo_key=?, updated_at=? WHERE id=?")
    .bind(look.qrStyle, look.qrDark, look.qrLight, look.qrLogoKey, Date.now(), page.id).run();

  locals.cfContext.waitUntil(purgeQrCacheBestEffort(env, page.slug));

  return json({ ok: true }, 200);
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// BOOTH HOT-PATH FIX (qr.ts, Task 5): the booth's default (no explicit style/dark/
// light/logo_key query) QR render is edge-cached under a key that does NOT vary by
// the resolved look, so cache hits never pay a D1 read — which means a saved look
// change must invalidate that cache entry itself rather than rely on the key
// changing. Same allowlist/order /api/qr.ts's own GET uses for its default-path
// PUT key — MUST be built via canonicalCacheKey, not a hand-built URL string (a
// hand-built one silently mismatches the sorted/allowlisted key and deletes
// nothing). Reused (not owned) by tests to prove the delete key equals the put key.
export const QR_CACHE_DELETE_ALLOW = ["slug", "format", "size", "label", "download", "preview"] as const;

// The 3 default-render combos the app's own /api/qr callers actually hit without an
// explicit style/dark/light query (dashboard's inline QR, initial download-button
// state) — not an enumeration of every vendor-choosable format/size/label/download
// combo, which is unbounded (free-text inch size × 3 formats × labels × download).
// ponytail: a custom size/format the vendor picked falls back to the 1h max-age
// qr.ts now caps saved-look renders at, rather than an exact purge; add more
// combos here if a specific one becomes hot enough to matter.
export function qrCacheKeysToDelete(siteUrl: string, slug: string): Request[] {
  const combos: Record<string, string>[] = [
    { format: "png", size: "4" },
    { format: "png", size: "6", download: "1" },
    { format: "svg", download: "1" },
  ];
  return combos.map((combo) => {
    const u = new URL(`${siteUrl.replace(/\/$/, "")}/api/qr`);
    u.searchParams.set("slug", slug);
    for (const [k, v] of Object.entries(combo)) u.searchParams.set(k, v);
    return canonicalCacheKey(u, QR_CACHE_DELETE_ALLOW);
  });
}

// Every real /api/qr caller resolves the relative path on stallco.de, so delete
// keys must use the same PUBLIC_SITE_URL origin as the route's cache PUT.
//
// This used to be a zone-level purge_cache REST call. Per Cloudflare's own docs
// that can't reliably evict Worker-custom-keyed caches.default entries (this
// route's cache key isn't the plain request URL the zone cache normally keys on),
// and Cache-Tag purging — which WOULD reach it — is Enterprise-only; this zone
// isn't. So this is now a colo-local best-effort caches.default.delete() of the
// exact keys /api/qr's own default-path PUT would have used: it only clears the
// colo that handles THIS save request. Every other colo self-heals within the 1h
// max-age qr.ts now caps saved-look renders at — that TTL, not this delete, is the
// actual staleness guarantee.
async function purgeQrCacheBestEffort(env: Env, slug: string): Promise<void> {
  if (!env.PUBLIC_SITE_URL) return;
  for (const key of qrCacheKeysToDelete(env.PUBLIC_SITE_URL, slug)) {
    await cacheDelete(key).catch(() => {});
  }
}
