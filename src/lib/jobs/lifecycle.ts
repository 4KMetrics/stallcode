import { kvPageKeysForDeletion } from "../render";
const DAY_MS = 24 * 60 * 60 * 1000;
const GRACE_DAYS = 180;
export async function runLifecycle(env: Env, now: number): Promise<void> {
  await env.DB.prepare("UPDATE booth_pages SET status='read_only', updated_at=? WHERE status='active' AND expires_at < ?").bind(now, now).run();
  const cutoff = now - GRACE_DAYS * DAY_MS;
  const toArchive = await env.DB.prepare(
    "SELECT id, slug, name, tagline, avatar_url FROM booth_pages WHERE status='read_only' AND expires_at < ?"
  ).bind(cutoff).all<{ id: string; slug: string; name: string; tagline: string; avatar_url: string | null }>();
  for (const p of toArchive.results) {
    const snapshot = JSON.stringify({ name: p.name, tagline: p.tagline, avatarUrl: p.avatar_url });
    // Drop the KV blob entirely so a scan of an archived slug misses KV and falls through
    // to the D1 path in [slug].ts, which 404s (status='archived' ∉ active/read_only) WITHOUT
    // logging a scan_event. Writing an "offline stub" here instead made [slug].ts treat it as
    // a live page: served 200 and recorded junk scan rows on every scan, forever.
    // ponytail: the CDN still serves the cached live page for up to max-age+SWR (~25h) after
    // archive — acceptable (the page was viewable through the whole 180d grace anyway); add a
    // per-slug purgeCache call (see src/pages/api/links.ts) if that staleness ever matters.
    for (const key of kvPageKeysForDeletion(p.slug)) await env.KV.delete(key);
    await env.DB.batch([
      env.DB.prepare("UPDATE booth_pages SET status='archived', archived_snapshot=?, updated_at=? WHERE id=?").bind(snapshot, now, p.id),
      env.DB.prepare("INSERT OR IGNORE INTO slug_tombstones (slug, reason, tombstoned_at) VALUES (?, 'archived_expired', ?)").bind(p.slug, now),
    ]);
  }
}
