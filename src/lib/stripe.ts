import Stripe from "stripe";
import { getStyle } from "./styles";

export function stripeClient(env: Env): Stripe {
  return new Stripe(env.STRIPE_SECRET_KEY, {
    // apiVersion omitted — SDK uses its pinned default (2025-02-24.acacia in 17.7.0)
    httpClient: Stripe.createFetchHttpClient(), // Workers-compatible (no Node http)
  });
}

export type Plan = "monthly" | "yearly";

export const PLANS: Record<Plan, { unit_amount: number; interval: "month" | "year" }> = {
  monthly: { unit_amount: 499, interval: "month" }, // $4.99/mo
  yearly: { unit_amount: 5000, interval: "year" },  // $50/yr
};

export async function createBoothCheckout(
  env: Env,
  slug: string,
  handoffToken: string,
  plan: Plan = "monthly",
  // Unix seconds; coupled to the slug reservation so the hold and the checkout
  // window expire together. Omit to use Stripe's 24h default.
  expiresAt?: number
): Promise<Stripe.Checkout.Session> {
  const stripe = stripeClient(env);
  const p = PLANS[plan] ?? PLANS.monthly;
  return stripe.checkout.sessions.create({
    mode: "subscription",
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    // Payment methods come from the DASHBOARD's dynamic configuration (owner
    // curates: cards, Apple/Google Pay, Link, Cash App). Pinning
    // payment_method_types here would silently override that config — it did,
    // until 2026-07-06. Subscription mode already filters to recurring-capable
    // methods, so no async-settlement surprises.
    // Checkout shows an explicit ToS-agreement checkbox; the ToS/privacy URLs
    // live in Stripe Business→Public details. Completes the consent chain
    // (site notice → tos_accepted_at stamp → agreement at the money moment).
    consent_collection: { terms_of_service: "required" },
    // Promo codes are managed entirely in the Stripe dashboard (coupon + promotion
    // code, single-use/expiring). Used for launch smoke tests ($0 first invoice,
    // identical code path) and future marketing codes. No app-side special casing.
    allow_promotion_codes: true,
    line_items: [
      {
        price_data: {
          currency: "usd",
          unit_amount: p.unit_amount,
          recurring: { interval: p.interval },
          product_data: { name: `StallCode booth page — ${slug}` },
        },
        quantity: 1,
      },
    ],
    metadata: { handoff_token: handoffToken, slug, plan },
    subscription_data: { metadata: { handoff_token: handoffToken, slug, plan } },
    success_url: `${env.PUBLIC_SITE_URL}/checkout/return?session_id={CHECKOUT_SESSION_ID}`,
    // Carry the handoff token so /new can release the reservation + expire this
    // session on cancel — otherwise the buyer's own slug stays locked for 31 min.
    cancel_url: `${env.PUBLIC_SITE_URL}/new?canceled=1&ht=${handoffToken}`,
  });
}

// The one-shot QR product: a single $2.99 payment that mints a static QR encoding
// the buyer's OWN url — no hosted page, no account. Every look ships at this one
// price (founder decision 2026-07-19); the chosen look rides in metadata for
// fulfillment, never as a price discriminator.
//
// metadata.sku="one_shot" is the webhook's fulfillment discriminator; target_url is
// the payload it encodes. No customer_email prefill — Stripe collects it (this
// funnel's whole point is email capture), and the webhook reads it back from
// customer_details.
export async function createOneShotCheckout(
  env: Env,
  url: string,
  styleId = "plain",
  // "My colors" (Task 4 UI): an arbitrary buyer-picked #rrggbb pair, already
  // gated by isValidQrColorPair + the decode gate at the checkout.ts trust
  // boundary before this is ever called. Additive — a curated styleId and a
  // custom pair are mutually exclusive in practice, but both ride metadata
  // independently so fulfillment (Task 3) can read whichever is present.
  colors?: { dark: string; light: string },
  // "My logo" (Task 4 UI): the R2 key (oneshot-pending/<uuid>.png) of an upload
  // already verified + decode-gated at the checkout.ts trust boundary. Rides
  // metadata only — fulfillment (webhook) copies it onto the row unchanged.
  logoKey?: string
): Promise<Stripe.Checkout.Session> {
  // Every look ships at the same $2.99 (pricing collapse, 2026-07-19). Registry-validate
  // the style at the trust boundary (getStyle falls back to plain for a bogus id) — style_id
  // rides the metadata only so fulfillment renders the look the buyer picked; an absent/plain
  // style_id renders plain.
  const style = getStyle(styleId);
  const paidStyle = style.id !== "plain" ? style.id : null;
  return stripeClient(env).checkout.sessions.create({
    mode: "payment",
    // ToS checkbox + dashboard-driven payment methods, exactly as createBoothCheckout.
    consent_collection: { terms_of_service: "required" },
    line_items: [
      {
        price_data: {
          currency: "usd",
          unit_amount: 299,
          product_data: { name: "StallCode one-shot QR" },
        },
        quantity: 1,
      },
    ],
    metadata: {
      sku: "one_shot",
      target_url: url,
      ...(paidStyle ? { style_id: paidStyle } : {}),
      ...(colors ? { dark_hex: colors.dark, light_hex: colors.light } : {}),
      ...(logoKey ? { logo_key: logoKey } : {}),
    },
    success_url: `${env.PUBLIC_SITE_URL}/oneshot/done?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${env.PUBLIC_SITE_URL}/oneshot?canceled=1`,
  });
}

// Self-serve billing management (cancel, update card, view invoices) via Stripe's
// hosted Customer Portal. We store the subscription id, not the customer id, so
// derive the customer from the subscription. Returns the portal URL, or null if
// the customer can't be resolved. Cancelling here fires customer.subscription.deleted,
// which the webhook already handles (lapse the page).
export async function createBillingPortalSession(env: Env, subscriptionId: string): Promise<string | null> {
  const stripe = stripeClient(env);
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const customer = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
  if (!customer) return null;
  const portal = await stripe.billingPortal.sessions.create({
    customer,
    return_url: `${env.PUBLIC_SITE_URL}/app`,
  });
  return portal.url;
}
