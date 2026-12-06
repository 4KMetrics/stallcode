export const RESERVED_SLUGS = new Set([
  "admin", "app", "api", "login", "logout", "new", "pricing", "static",
  "assets", "legal", "support", "help", "about", "settings", "dashboard",
  "webhooks", "claim", "healthz", "robots", "favicon", "sitemap",
  "acceptable-use", "checkout", "example", "guides", "oneshot", "privacy",
  "terms", "_astro", "cdn-cgi", "icons",
]);

const SLUG_RE = /^[a-z0-9_-]{1,40}$/;

export function normalizeSlug(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateSlug(raw: string): { ok: true } | { ok: false; reason: string } {
  const slug = normalizeSlug(raw);
  if (slug.length === 0) return { ok: false, reason: "Slug cannot be empty." };
  if (slug.length > 40) return { ok: false, reason: "Slug must be 40 characters or fewer." };
  if (!SLUG_RE.test(slug)) return { ok: false, reason: "Use only letters, numbers, dashes, underscores." };
  if (RESERVED_SLUGS.has(slug)) return { ok: false, reason: "That name is reserved." };
  return { ok: true };
}

// Cross-table availability: a slug is taken if it exists as an active page,
// a LIVE (non-expired) pending reservation, OR a permanent tombstone.
export async function isSlugAvailable(db: D1Database, raw: string): Promise<boolean> {
  const slug = normalizeSlug(raw);
  // Time-based expiry release; Plan 4 replaces this with a Stripe-verified cleanup Worker
  // that confirms the session is actually unpaid before freeing (avoids freeing a paid-but-webhook-delayed slug).
  const row = await db
    .prepare(
      `SELECT
         (SELECT 1 FROM booth_pages WHERE slug = ?1) AS in_pages,
         (SELECT 1 FROM slug_reservations WHERE slug = ?1 AND expires_at > ?2) AS in_resv,
         (SELECT 1 FROM slug_tombstones WHERE slug = ?1) AS in_tomb`
    )
    .bind(slug, Date.now())
    .first<{ in_pages: number | null; in_resv: number | null; in_tomb: number | null }>();
  return !row?.in_pages && !row?.in_resv && !row?.in_tomb;
}
