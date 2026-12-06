import { kvPageKeysForDeletion } from "./render";
import { stripeClient } from "./stripe";

/**
 * Erase all personal data for a user (GDPR Art.17 / CCPA). Deletes every row that
 * references the user — directly (user_id), via their pages (page_id), or by email
 * (paid_unfulfilled, one_shot_purchases) — plus what lives outside D1: uploaded
 * logos in R2 (named by booth_pages.qr_logo_key / one_shot_purchases.logo_key), the
 * legacy `logo:<pageId>` KV blobs, and the KV page blobs. Children are deleted
 * before parents because D1 enforces foreign keys. Idempotent: a no-op for an
 * unknown user.
 *
 * Order matters. Logos go FIRST, while the rows that name them still exist: if
 * storage fails, this throws with nothing erased and the operator retries. Deleting
 * the rows first would orphan the objects with no pointer left to find them.
 *
 * Active Stripe subscriptions are cancelled before the rows go: erasing D1 forgets
 * the subscription id, and an "erased" user must not keep being billed. A failed
 * cancellation is reported to the caller (operator finishes it in the Stripe
 * dashboard by email) and does not abort the local erasure.
 *
 * paid_unfulfilled and one_shot_purchases are REDACTED, not deleted: both are
 * financial records (legal-obligation lawful basis, GDPR Art.17(3)(b)), so the row
 * skeleton (session id, payment intent, status, timestamps) is retained while the
 * PII is removed. Stripe holds the authoritative payment record.
 */
export async function deleteUser(env: Env, userId: string): Promise<{ deletedPages: number; failedSubscriptionCancels: string[]; failedCachePurges: string[] }> {
  const pages = await env.DB.prepare("SELECT id, slug, qr_logo_key FROM booth_pages WHERE user_id=?")
    .bind(userId).all<{ id: string; slug: string; qr_logo_key: string | null }>();
  const userRow = await env.DB.prepare("SELECT email FROM users WHERE id=?")
    .bind(userId).first<{ email: string }>();
  const email = userRow?.email.toLowerCase();

  await purgeLogos(env, [
    ...pages.results.map((p) => p.qr_logo_key),
    ...(email ? await oneShotLogoKeys(env, email) : []),
  ]);
  for (const p of pages.results) await env.KV.delete(`logo:${p.id}`);

  const subs = await env.DB.prepare(
    "SELECT stripe_subscription_id AS id FROM booth_pages WHERE user_id=? AND stripe_subscription_id IS NOT NULL"
  ).bind(userId).all<{ id: string }>();
  const failedSubscriptionCancels: string[] = [];
  for (const sub of subs.results) {
    try {
      await stripeClient(env).subscriptions.cancel(sub.id);
    } catch (e) {
      console.error("erasure: subscription cancel failed", sub.id, e);
      failedSubscriptionCancels.push(sub.id);
    }
  }

  const childOfPages = "page_id IN (SELECT id FROM booth_pages WHERE user_id=?)";
  const stmts = [
    env.DB.prepare(`DELETE FROM link_blocks WHERE ${childOfPages}`).bind(userId),
    env.DB.prepare(`DELETE FROM scan_events WHERE ${childOfPages}`).bind(userId),
    env.DB.prepare(`DELETE FROM scan_aggregates WHERE ${childOfPages}`).bind(userId),
    env.DB.prepare(`DELETE FROM reminder_log WHERE ${childOfPages}`).bind(userId),
    env.DB.prepare("DELETE FROM purchases WHERE user_id=?").bind(userId),
    env.DB.prepare("DELETE FROM oauth_accounts WHERE user_id=?").bind(userId),
    env.DB.prepare("DELETE FROM magic_link_tokens WHERE user_id=?").bind(userId),
    env.DB.prepare("DELETE FROM otp_tokens WHERE user_id=?").bind(userId),
    env.DB.prepare("DELETE FROM booth_pages WHERE user_id=?").bind(userId),
    env.DB.prepare("DELETE FROM users WHERE id=?").bind(userId),
  ];
  if (email) stmts.push(...redactByEmailStmts(env, email));
  await env.DB.batch(stmts);

  // KV page blobs go AFTER the rows: purged earlier, a visitor's request could
  // re-render the page from D1 and put it straight back. The slug they derive
  // from is gone now, so a failed delete is reported by key, not thrown: the
  // operator removes it by hand (a cached page never expires on its own).
  const failedCachePurges: string[] = [];
  for (const p of pages.results) {
    for (const key of kvPageKeysForDeletion(p.slug)) {
      await env.KV.delete(key).catch((e) => {
        console.error("erasure: cached page delete failed", key, e);
        failedCachePurges.push(key);
      });
    }
  }

  return { deletedPages: pages.results.length, failedSubscriptionCancels, failedCachePurges };
}

// Stripe returns the email as the buyer typed it and these two tables store it
// that way, while accounts (and the admin route's input) are lowercased.
async function oneShotLogoKeys(env: Env, email: string): Promise<string[]> {
  const rows = await env.DB.prepare(
    "SELECT logo_key FROM one_shot_purchases WHERE lower(email)=? AND logo_key IS NOT NULL"
  ).bind(email).all<{ logo_key: string }>();
  return rows.results.map((r) => r.logo_key);
}

// Deletes whatever key the row holds; a missing object is not an error in R2.
async function purgeLogos(env: Env, keys: (string | null)[]): Promise<void> {
  const present = keys.filter((k): k is string => !!k);
  if (present.length) await env.QR_ASSETS.delete(present);
}

// email/url are NOT NULL (0016), so the one-shot PII is blanked to '' rather than
// NULL; /api/oneshot/qr treats an empty url as gone.
function redactByEmailStmts(env: Env, email: string) {
  return [
    env.DB.prepare(
      "UPDATE paid_unfulfilled SET customer_email=NULL, metadata_json=NULL WHERE lower(customer_email)=?"
    ).bind(email),
    env.DB.prepare(
      "UPDATE one_shot_purchases SET email='', url='', logo_key=NULL WHERE lower(email)=?"
    ).bind(email),
  ];
}

/**
 * Erasure for an email with NO users row — the state paid_unfulfilled rows are
 * born in (paid checkout that never provisioned) and the only state a one-shot
 * buyer is ever in. Returns how many rows were redacted. `email` must be lowercased.
 */
export async function eraseByEmail(env: Env, email: string): Promise<number> {
  await purgeLogos(env, await oneShotLogoKeys(env, email));
  const results = await env.DB.batch(redactByEmailStmts(env, email));
  return results.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
}
