/**
 * Which of a user's booth_pages a dashboard action targets.
 *
 * `requested` is the client-supplied ?b= page id and is NEVER trusted: it's
 * honored only when it actually belongs to `userId`. Absent / foreign / bogus →
 * fall back to the user's default page — subscribed-first, then newest — the
 * same ORDER BY the dashboard and every /api endpoint already used. Returns the
 * validated page id, or null when the user owns no pages.
 *
 * One guard shared by dashboard endpoints: the ownership check lives here so no
 * endpoint can edit, cancel, or bill the wrong booth for a multi-booth vendor.
 */
export async function selectUserPageId(
  db: D1Database,
  userId: string,
  requested: string | null | undefined,
): Promise<string | null> {
  if (requested) {
    const owned = await db
      .prepare("SELECT id FROM booth_pages WHERE id=? AND user_id=?")
      .bind(requested, userId)
      .first<{ id: string }>();
    if (owned) return owned.id;
  }
  const def = await db
    .prepare("SELECT id FROM booth_pages WHERE user_id=? ORDER BY (stripe_subscription_id IS NOT NULL) DESC, created_at DESC")
    .bind(userId)
    .first<{ id: string }>();
  return def?.id ?? null;
}
