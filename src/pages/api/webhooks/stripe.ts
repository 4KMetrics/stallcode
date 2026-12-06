import type { APIRoute } from "astro";
import { stripeClient } from "../../../lib/stripe";
import { provisionFromCheckout, applyInvoicePaid, applySubscriptionDeleted } from "../../../lib/provision";
import { generateMagicToken, hashToken } from "../../../lib/auth";
import { sendClaimEmail, sendOneShotEmail } from "../../../lib/email";
import { getStyle, isValidQrColorPair } from "../../../lib/styles";
import { isOneshotLogoKey } from "../../../lib/qr-logo";
import { emit } from "../../../lib/telemetry";
import { env } from "cloudflare:workers";

export const POST: APIRoute = async ({ request, locals }) => {
  const ctx = locals.cfContext;
  const start = Date.now();
  const sig = request.headers.get("stripe-signature") ?? "";
  const raw = await request.text();

  let evt: { type: string; data: { object: any } };
  try {
    evt = (await stripeClient(env).webhooks.constructEventAsync(
      raw, sig, env.STRIPE_WEBHOOK_SECRET
    )) as any;
  } catch {
    emit(env, ctx, { event_type: "webhook", outcome: "bad_signature", duration_ms: Date.now() - start });
    return new Response("bad signature", { status: 400 });
  }

  // One `webhook` event per delivery. `outcome`/`stripe_session_id` are set through
  // the branches below and flushed once in `finally` (dashboard panel 2).
  let outcome = "ignored";
  let stripeSessionId: string | undefined;
  try {
  if (evt.type === "checkout.session.completed" || evt.type === "checkout.session.async_payment_succeeded") {
    const o = evt.data.object;
    stripeSessionId = o.id;

    // A delayed payment method (bank debit) completes the Checkout BEFORE the
    // money lands: payment_status is "unpaid" here, and Stripe sends
    // async_payment_succeeded if it later settles. Fulfil only settled sessions
    // ("no_payment_required" is a $0 checkout, e.g. a 100%-off promotion code).
    // Every branch below is idempotent, so the later event is safe to run.
    if (o.payment_status !== "paid" && o.payment_status !== "no_payment_required") {
      outcome = "awaiting_payment";
      return new Response("ok", { status: 200 });
    }

    // The one-shot QR product (TASK #27): pay once, get a static QR of the buyer's OWN
    // url. Additive early branch keyed on sku — the booth provisioning below is untouched.
    if (o.metadata?.sku === "one_shot") {
      const target = o.metadata?.target_url ?? "";
      const email = (o.customer_details?.email ?? o.customer_email ?? "").trim();
      // Every look ships at the same $2.99 (pricing collapse, Task 1) — sku is always
      // "one_shot"; the look itself (style_id / dark_hex / light_hex) rides separately.
      // Registry-validated so a tampered metadata id can't emit an unverified code.
      const styleId = getStyle(o.metadata?.style_id ?? "plain").id;
      const rowStyle = styleId === "plain" ? null : styleId;
      const paymentIntent = typeof o.payment_intent === "string" ? o.payment_intent : (o.payment_intent?.id ?? null);

      // LOOK PERSISTENCE (Task 3): checkout already gated an arbitrary dark/light pair
      // (isValidQrColorPair + decode gate) before minting the session — this re-validates
      // as defense in depth. An invalid/tampered pair must never crash fulfillment (the
      // buyer already paid): store NULL (renders plain, same as no colors purchased) and
      // leave a durable, operator-visible trace instead of silently dropping it.
      const metaDark = typeof o.metadata?.dark_hex === "string" ? o.metadata.dark_hex : undefined;
      const metaLight = typeof o.metadata?.light_hex === "string" ? o.metadata.light_hex : undefined;
      const colorsValid = isValidQrColorPair(metaDark, metaLight);
      const rowDark = colorsValid ? metaDark! : null;
      const rowLight = colorsValid ? metaLight! : null;
      if ((metaDark || metaLight) && !colorsValid) {
        emit(env, ctx, {
          event_type: "purchase", outcome: "one_shot_invalid_colors",
          stripe_session_id: o.id, dark_hex: metaDark, light_hex: metaLight,
        });
      }

      // "My logo" (Task 4): copy metadata.logo_key onto the row verbatim — checkout
      // already verified + decode-gated it against R2 before minting the session.
      // A cheap shape check (not a re-fetch/re-decode — that's the render-time
      // invariant net's job) catches obvious tampering; a malformed value stores
      // NULL (renders without a logo, same as no logo purchased) rather than a
      // value the render path would have to distrust anyway.
      const metaLogoKey = typeof o.metadata?.logo_key === "string" ? o.metadata.logo_key : undefined;
      const logoKeyValid = metaLogoKey === undefined || isOneshotLogoKey(metaLogoKey);
      const rowLogoKey = logoKeyValid ? (metaLogoKey ?? null) : null;
      if (metaLogoKey && !logoKeyValid) {
        emit(env, ctx, {
          event_type: "purchase", outcome: "one_shot_invalid_logo_key",
          stripe_session_id: o.id,
        });
      }

      // Insert-first idempotency: UNIQUE(stripe_session_id) makes a Stripe replay a no-op.
      // changes===0 ⇒ already fulfilled ⇒ do NOT re-email (mirrors the provision replay guard).
      const ins = await env.DB.prepare(
        "INSERT OR IGNORE INTO one_shot_purchases (id,stripe_session_id,payment_intent,email,url,sku,refunded,style_id,dark_hex,light_hex,logo_key,created_at) VALUES (?,?,?,?,?,?,0,?,?,?,?,?)"
      ).bind(crypto.randomUUID(), o.id, paymentIntent, email, target, "one_shot", rowStyle, rowDark, rowLight, rowLogoKey, Date.now()).run();

      if (ins.meta.changes === 0) {
        outcome = "replay";
        return new Response("ok", { status: 200 });
      }
      outcome = "one_shot";
      emit(env, ctx, { event_type: "purchase", outcome: "one_shot", stripe_session_id: o.id, sku: "one_shot" });

      // Delivery email: the buyer's QR inline + PNG/PDF attachments + the booth upsell.
      // Swallow send failures so a flaky provider can't make Stripe retry an already-committed
      // fulfillment — the row is the source of truth and the download links still work.
      if (email && target) {
        const manageUrl = `${env.PUBLIC_SITE_URL}/oneshot/done?session_id=${o.id}`;
        try {
          await sendOneShotEmail(
            env, email, target, manageUrl, rowStyle ?? undefined,
            rowDark && rowLight ? { dark: rowDark, light: rowLight } : undefined,
            rowLogoKey ?? undefined
          );
        } catch (e) {
          emit(env, ctx, { event_type: "email", outcome: "failed", kind: "one_shot", stripe_session_id: o.id, error: String(e) });
        }
      }
      return new Response("ok", { status: 200 });
    }

    const result = await provisionFromCheckout(env, {
      id: o.id,
      customerEmail: o.customer_details?.email ?? o.customer_email ?? "",
      handoffToken: o.metadata?.handoff_token ?? "",
      slug: o.metadata?.slug ?? "",
      subscriptionId: typeof o.subscription === "string" ? o.subscription : o.subscription?.id,
      plan: o.metadata?.plan === "yearly" ? "yearly" : "monthly",
    });
    outcome = result.outcome; // provisioned | replay | paid_unfulfilled

    // Only send on first provision — NOT on replay (which means Stripe retried an already-committed event).
    // Sending on replay would spam the user with duplicate claim links.
    if (result.outcome === "provisioned") {
      const token = generateMagicToken();
      const hash = await hashToken(token);

      const now = Date.now();
      // 7-day TTL — generous window for a just-paid user to claim their page;
      // intentionally longer than a routine sign-in token.
      await env.DB.prepare(
        "INSERT INTO magic_link_tokens (token_hash,user_id,purpose,expires_at,created_at) VALUES (?,?,?,?,?)"
      ).bind(hash, result.userId, "claim_handoff", now + 7 * 24 * 60 * 60 * 1000, now).run();

      const claimUrl = `${env.PUBLIC_SITE_URL}/api/claim?token=${token}`;

      // Swallow email errors so a flaky email provider never causes Stripe to retry
      // an already-committed provision. If the send fails, the token row is orphaned
      // (harmless — it expires in 7 days). Recovery in V1 is a manual resend.
      try {
        await sendClaimEmail(env, result.email, result.slug, claimUrl, result.accountCreated, result.qrLook);
      } catch (e) {
        emit(env, ctx, { event_type: "email", outcome: "failed", kind: "claim", stripe_session_id: o.id, error: String(e) });
      }
    }
  } else if (evt.type === "checkout.session.expired") {
    const token = evt.data.object.metadata?.handoff_token ?? "";
    await env.DB.prepare("DELETE FROM slug_reservations WHERE handoff_token=?").bind(token).run();
    outcome = "reservation_released";
  } else if (evt.type === "invoice.paid") {
    const o = evt.data.object;
    // subscription id location varies across Stripe API versions
    const subId = typeof o.subscription === "string"
      ? o.subscription
      : (o.subscription?.id ?? o.parent?.subscription_details?.subscription);
    // A plan switch via the Stripe portal produces a multi-line proration invoice; the
    // renewal period end is NOT guaranteed to be lines[0] (a short proration line can
    // sit first). Take the furthest line period end so we never lapse a still-billing
    // page to read-only. Falls back to top-level period_end when there are no lines.
    const periodEndSec = Math.max(0, ...(o.lines?.data ?? []).map((l: any) => l?.period?.end ?? 0)) || o.period_end;
    if (subId && periodEndSec) {
      await applyInvoicePaid(env, subId, periodEndSec * 1000);
      outcome = "invoice_paid";
    } else {
      outcome = "invoice_unmatched"; // subId or period end missing — operator-visible, not "ignored"
    }
  } else if (evt.type === "customer.subscription.deleted") {
    // Stripe sets cancellation_details.reason='cancellation_requested' for a vendor
    // self-cancel (cancel_at_period_end) vs 'payment_failed' when dunning exhausts.
    const selfCanceled = evt.data.object.cancellation_details?.reason === "cancellation_requested";
    await applySubscriptionDeleted(env, evt.data.object.id, Date.now(), selfCanceled);
    outcome = "subscription_deleted";
  } else if (evt.type === "charge.refunded") {
    // One-shot refund: flip the matching purchase so /api/oneshot/qr 403s further downloads.
    // The Charge carries no session id, only the PaymentIntent — so we map by that (stored at
    // fulfillment). Scoped to refunded=0 so a replayed event doesn't re-emit; a charge that
    // maps to no one_shot row (for example, a booth refund) simply matches nothing here.
    const o = evt.data.object;
    const pi = typeof o.payment_intent === "string" ? o.payment_intent : o.payment_intent?.id;
    if (pi) {
      const upd = await env.DB.prepare(
        "UPDATE one_shot_purchases SET refunded=1 WHERE payment_intent=? AND refunded=0"
      ).bind(pi).run();
      if (upd.meta.changes > 0) {
        outcome = "one_shot_refunded";
        emit(env, ctx, { event_type: "refund", outcome: "one_shot", sku: "one_shot", payment_intent: pi });
      }
    }
  }

  return new Response("ok", { status: 200 });
  } finally {
    emit(env, ctx, {
      event_type: "webhook", outcome, duration_ms: Date.now() - start,
      ...(stripeSessionId ? { stripe_session_id: stripeSessionId } : {}),
    });
  }
};
