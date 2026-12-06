import { isUniqueViolation } from "./d1";
import { firstWebsiteLink, suggestThemeFromSite } from "./theme-from-site";
import { stampTosAccepted } from "./auth";
import { kvPageKey, renderBoothHtml, validateLinkBlocks, type BoothBlob, type BoothLink } from "./render";
import { PLANS, type Plan } from "./stripe";
import type { SavedQrLook } from "./qr-look";

export interface CheckoutSession {
  id: string;
  customerEmail: string;
  handoffToken: string;
  slug: string;
  subscriptionId?: string;
  plan?: Plan;
}

export type ProvisionResult =
  | { outcome: "provisioned"; userId: string; email: string; slug: string; accountCreated: boolean; qrLook: SavedQrLook }
  | { outcome: "replay" }
  | { outcome: "paid_unfulfilled" };

const DAY_MS = 24 * 60 * 60 * 1000;
// Covers the first billing period; each invoice.paid webhook then slides expires_at
// forward to the new period end + RENEW_GRACE_MS (absorbs Stripe dunning retries).
export const RENEW_GRACE_MS = 7 * DAY_MS;
const PLAN_PERIOD_MS: Record<Plan, number> = { monthly: 31 * DAY_MS, yearly: 366 * DAY_MS };

type Snapshot = {
  name: string;
  tagline: string;
  avatarUrl: string | null;
  links: BoothLink[];
  // QR look (plan-feat-look-step.md Task 5): /api/publish already ran the SAME
  // founder-invariant gate (lib/qr-look.ts, mirroring checkout.ts) against this
  // slug's own target BEFORE writing the KV handoff — this blob is server-authored,
  // not client-suppliable at provision time, so there is no second trust boundary
  // to re-verify across (unlike Stripe metadata, which the one-shot webhook DOES
  // re-validate). Only a cheap shape check runs here, as a "never let a corrupted
  // JSON blob crash provisioning" net — never a decode/R2 re-check.
  qrStyle: string | null;
  qrDark: string | null;
  qrLight: string | null;
  qrLogoKey: string | null;
};

function safeParseSnapshot(raw: string | null): Snapshot | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    if (o && typeof o === "object") {
      return {
        name: o.name ?? "",
        tagline: o.tagline ?? "",
        avatarUrl: o.avatarUrl ?? null,
        links: validateLinkBlocks(Array.isArray(o.links) ? o.links : [], "tolerant").blocks,
        qrStyle: typeof o.qrStyle === "string" ? o.qrStyle : null,
        qrDark: typeof o.qrDark === "string" ? o.qrDark : null,
        qrLight: typeof o.qrLight === "string" ? o.qrLight : null,
        qrLogoKey: typeof o.qrLogoKey === "string" ? o.qrLogoKey : null,
      };
    }
  } catch {}
  return null;
}

// Renewal (invoice.paid): slide expires_at to the new period end (+grace) and
// reactivate a lapsed page. No-op for unknown subscription ids — the first invoice
// can race provision, which is harmless since provision already covers period 1.
export async function applyInvoicePaid(env: Env, subscriptionId: string, periodEndMs: number): Promise<void> {
  // Reactivation clears the lapse-reminder slate so a FUTURE lapse re-notifies.
  // reminder_log's PK is (page_id, stage) with fixed lapse ids; without this the
  // second lapse's INSERT OR IGNORE no-ops and the vendor gets no "has lapsed"
  // email — the one notice that lands while the card is still fixable. Gated on
  // status='read_only' so a normal (still-active) renewal is a no-op; pre_renewal
  // rows use a different stage prefix and are left intact.
  await env.DB.prepare(
    "DELETE FROM reminder_log WHERE stage IN ('lapsed','grace60','grace150') AND page_id IN (SELECT id FROM booth_pages WHERE stripe_subscription_id=? AND status='read_only')"
  ).bind(subscriptionId).run();
  // A successful renewal charge means the subscription is NOT canceled: clear any
  // scheduled-cancel marker so the dashboard drops the "cancels on <date>" notice
  // (covers a vendor who re-activated in the Stripe portal, then renewed).
  await env.DB.prepare(
    "UPDATE booth_pages SET expires_at=?, status=CASE WHEN status='read_only' THEN 'active' ELSE status END, cancel_reason=NULL, updated_at=? WHERE stripe_subscription_id=? AND status!='archived'"
  ).bind(periodEndMs + RENEW_GRACE_MS, Date.now(), subscriptionId).run();
}

// Cancellation (user-initiated or dunning exhausted): lapse immediately.
// The lifecycle cron archives it after the existing 180-day grace window.
export async function applySubscriptionDeleted(env: Env, subscriptionId: string, now: number, selfCanceled = false): Promise<void> {
  // Record WHY it lapsed so the reminder job can tell a deliberate cancellation
  // ('user') from a failed-card dunning exhaustion ('payment') and pick honest copy.
  await env.DB.prepare(
    "UPDATE booth_pages SET status='read_only', expires_at=?, cancel_reason=?, updated_at=? WHERE stripe_subscription_id=? AND status='active'"
  ).bind(now, selfCanceled ? "user" : "payment", now, subscriptionId).run();
}

// On replay, record a subscription id the winning provisioner didn't have yet: if
// the /checkout/return race winner committed before Stripe populated session.subscription,
// the webhook replay is the page's last chance to record it — otherwise renewals and
// cancellations never match and the page silently lapses while Stripe keeps billing.
// Keyed on handoff_token (unique per checkout, present on the row); the IS NULL guard
// makes it a no-op that can never clobber an already-correct id. MUST run on BOTH replay
// exits — the top-of-function idempotency guard AND the UNIQUE-catch (concurrent race
// where the sub-less batch commits first and the sub-carrying one loses on UNIQUE).
async function backfillSubscriptionId(env: Env, s: CheckoutSession): Promise<void> {
  if (!s.subscriptionId) return;
  await env.DB.prepare(
    "UPDATE booth_pages SET stripe_subscription_id=?, updated_at=? WHERE handoff_token=? AND stripe_subscription_id IS NULL"
  ).bind(s.subscriptionId, Date.now(), s.handoffToken).run();
}

export async function provisionFromCheckout(env: Env, s: CheckoutSession): Promise<ProvisionResult> {
  // Idempotency guard (sequential replay: the winner already committed its row).
  const existing = await env.DB.prepare("SELECT 1 FROM purchases WHERE stripe_session_id=?").bind(s.id).first();
  if (existing) {
    await backfillSubscriptionId(env, s);
    return { outcome: "replay" };
  }

  // Normalize the (self-asserted) Stripe email once. Lowercasing is load-bearing:
  // OTP/OAuth match on lowercased email and the deletion cascade keys on it, so a
  // mixed-case value stored here would silently lock the user out and miss on erasure.
  const email = s.customerEmail.trim().toLowerCase();

  // Reservation lookup — missing => paid_unfulfilled, never auto-create from metadata.slug
  const resv = await env.DB.prepare("SELECT slug FROM slug_reservations WHERE handoff_token=?").bind(s.handoffToken).first<{ slug: string }>();
  if (!resv) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO paid_unfulfilled (id,stripe_session_id,customer_email,metadata_json,status,created_at) VALUES (?,?,?,?,?,?)"
    ).bind(crypto.randomUUID(), s.id, email, JSON.stringify(s), "needs_manual_resolution", Date.now()).run();
    return { outcome: "paid_unfulfilled" };
  }

  const snapshotRaw = await env.KV.get(`handoff:${s.handoffToken}`);
  const snapshot = safeParseSnapshot(snapshotRaw);
  const status = snapshot ? "active" : "awaiting_handoff";
  const now = Date.now();

  const effectiveSnapshot: Snapshot = snapshot ?? {
    name: "", tagline: "", avatarUrl: null, links: [],
    qrStyle: null, qrDark: null, qrLight: null, qrLogoKey: null,
  };

  // Did an account for this email exist BEFORE this checkout? This is the whole
  // basis of the instant-login grant: a brand-new account (no prior user) is safe
  // to auto-login (nothing to hijack); a pre-existing one is a potential victim and
  // must prove mailbox possession via the emailed claim link instead.
  const priorUser = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind(email).first<{ id: string }>();
  const accountCreated = !priorUser;

  // Pre-batch: insert user first, then resolve userId to avoid subquery dependency issues in batch
  const userId = crypto.randomUUID();
  await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)").bind(userId, email, now).run();

  // Resolve the actual user id (may differ from userId if the user already existed via INSERT OR IGNORE)
  const userRow = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind(email).first<{ id: string }>();
  if (!email || !userRow) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO paid_unfulfilled (id,stripe_session_id,customer_email,metadata_json,status,created_at) VALUES (?,?,?,?,?,?)"
    ).bind(crypto.randomUUID(), s.id, email, JSON.stringify(s), "needs_manual_resolution", Date.now()).run();
    return { outcome: "paid_unfulfilled" };
  }
  const resolvedUserId = userRow.id;

  const pageId = crypto.randomUUID();
  const purchaseId = crypto.randomUUID();
  const plan: Plan = s.plan === "yearly" ? "yearly" : "monthly";
  const expiresAt = now + PLAN_PERIOD_MS[plan] + RENEW_GRACE_MS;

  const stmts = [
    env.DB.prepare(
      `INSERT INTO booth_pages (id,user_id,slug,name,tagline,avatar_url,theme,status,expires_at,handoff_token,stripe_subscription_id,instant_grant,qr_style,qr_dark,qr_light,qr_logo_key,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      pageId, resolvedUserId, resv.slug, effectiveSnapshot.name, effectiveSnapshot.tagline, effectiveSnapshot.avatarUrl, "default", status, expiresAt, s.handoffToken, s.subscriptionId ?? null, accountCreated ? 1 : 0,
      effectiveSnapshot.qrStyle, effectiveSnapshot.qrDark, effectiveSnapshot.qrLight, effectiveSnapshot.qrLogoKey,
      now, now,
    ),
    env.DB.prepare(
      "INSERT INTO purchases (id,user_id,page_id,sku,amount_cents,stripe_session_id,purchased_at,expires_at) VALUES (?,?,?,?,?,?,?,?)"
    ).bind(purchaseId, resolvedUserId, pageId, "base", PLANS[plan].unit_amount, s.id, now, expiresAt),
    env.DB.prepare("DELETE FROM slug_reservations WHERE handoff_token=?").bind(s.handoffToken),
  ];

  effectiveSnapshot.links.forEach((link, i) => {
    stmts.push(
      env.DB.prepare("INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)")
        .bind(crypto.randomUUID(), pageId, link.type ?? "link", i, JSON.stringify(link), now)
    );
  });

  try {
    await env.DB.batch(stmts);
  } catch (err) {
    if (isUniqueViolation(err)) {
      // Concurrent race: the other provisioner committed first. If that winner
      // lacked the subscription id and we carry it, backfill before conceding.
      await backfillSubscriptionId(env, s);
      return { outcome: "replay" };
    }
    throw err;
  }

  // The buyer published through the consent line, so record provable agreement on
  // the resolved user row (first-consent-wins; no-op if they already have a stamp).
  await stampTosAccepted(env, resolvedUserId);

  // Zero-click auto-theme (founder direction 2026-07-18): the booth is BORN in
  // the vendor's own colors when their snapshot carries a website link and it
  // yields a confident palette; otherwise the Cascadia default. Runs once per
  // new page; every failure path is null — provisioning can never block on it.
  const site = firstWebsiteLink(effectiveSnapshot.links);
  const theme = site ? await suggestThemeFromSite(site) : null;
  if (theme) {
    await env.DB.prepare("UPDATE booth_pages SET theme_accent=?, theme_bg=?, updated_at=? WHERE id=?")
      .bind(theme.accent, theme.bg, Date.now(), pageId).run();
  }

  // Only write a KV blob when there is content (active status)
  if (status === "active") {
    const blob: BoothBlob = {
      slug: resv.slug,
      name: effectiveSnapshot.name,
      tagline: effectiveSnapshot.tagline,
      avatarUrl: effectiveSnapshot.avatarUrl,
      links: effectiveSnapshot.links,
      status: "active",
      themeAccent: theme?.accent ?? null,
      themeBg: theme?.bg ?? null,
    };
    await env.KV.put(kvPageKey(resv.slug), renderBoothHtml(blob));
  }

  return {
    outcome: "provisioned",
    userId: resolvedUserId,
    email,
    slug: resv.slug,
    accountCreated,
    qrLook: {
      qrStyle: effectiveSnapshot.qrStyle,
      qrDark: effectiveSnapshot.qrDark,
      qrLight: effectiveSnapshot.qrLight,
      qrLogoKey: effectiveSnapshot.qrLogoKey,
    },
  };
}
