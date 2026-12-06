import { describe, it, expect, vi, beforeEach } from "vitest";
import { env } from "cloudflare:test";

const retrieve = vi.fn();
vi.mock("../../src/lib/stripe", async (orig) => ({
  ...(await orig<any>()),
  stripeClient: () => ({ checkout: { sessions: { retrieve } } }),
}));

import { ownerFromCheckoutSession } from "../../src/lib/checkout-session";
import { provisionFromCheckout } from "../../src/lib/provision";

beforeEach(async () => {
  retrieve.mockReset();
  for (const t of ["link_blocks", "purchases", "booth_pages", "users", "slug_reservations"]) {
    await env.DB.exec(`DELETE FROM ${t}`);
  }
});

describe("ownerFromCheckoutSession", () => {
  it("returns null for an unpaid session", async () => {
    retrieve.mockResolvedValue({ id: "cs_1", payment_status: "unpaid", metadata: {}, customer_details: {} });
    expect(await ownerFromCheckoutSession(env as any, "cs_1")).toBeNull();
  });

  it("grants an instant session ONCE for a brand-new account, then never again (one-time grant)", async () => {
    // Seed a slug reservation so provisionFromCheckout finds the slug.
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug, handoff_token, stripe_session_id, expires_at, created_at) VALUES (?,?,?,?,?)"
    ).bind("jordan", "h_1", "cs_2", now + 3600_000, now).run();

    retrieve.mockResolvedValue({
      id: "cs_2",
      payment_status: "paid",
      metadata: { handoff_token: "h_1", slug: "jordan" },
      customer_details: { email: "jordan@example.com" }, // no prior account => new
    });

    const r = await ownerFromCheckoutSession(env as any, "cs_2");
    expect(r).not.toBeNull();
    const user = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind("jordan@example.com").first<{ id: string }>();
    expect(r!.userId).toBe(user!.id);

    // The grant is one-time: a replayed return URL yields NO session, but
    // provisioning stays idempotent (still exactly one page row).
    const r2 = await ownerFromCheckoutSession(env as any, "cs_2");
    expect(r2).toBeNull();
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM booth_pages WHERE slug=?").bind("jordan").first<{ n: number }>();
    expect(count!.n).toBe(1);
  });

  it("grants an instant session for a $0 no_payment_required checkout (100%-off promo)", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug, handoff_token, stripe_session_id, expires_at, created_at) VALUES (?,?,?,?,?)"
    ).bind("promo", "h_p", "cs_p", now + 3600_000, now).run();
    retrieve.mockResolvedValue({
      id: "cs_p",
      payment_status: "no_payment_required", // Stripe reports this for zero-amount sessions
      metadata: { handoff_token: "h_p", slug: "promo" },
      customer_details: { email: "promo@example.com" },
    });
    const r = await ownerFromCheckoutSession(env as any, "cs_p");
    expect(r).not.toBeNull();
  });

  it("refuses an instant session when the email already has an account (account-takeover guard)", async () => {
    const now = Date.now();
    // Victim already has an account (e.g. signed up via Google earlier).
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u_victim", "victim@example.com", now).run();
    // Attacker reserves a slug and pays, typing the victim's email (mixed case) at Stripe.
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug, handoff_token, stripe_session_id, expires_at, created_at) VALUES (?,?,?,?,?)"
    ).bind("attack", "h_atk", "cs_atk", now + 3600_000, now).run();
    retrieve.mockResolvedValue({
      id: "cs_atk",
      payment_status: "paid",
      subscription: "sub_a",
      metadata: { handoff_token: "h_atk", slug: "attack", plan: "monthly" },
      customer_details: { email: "Victim@Example.COM" }, // normalizes to the existing account
    });

    const r = await ownerFromCheckoutSession(env as any, "cs_atk");
    expect(r).toBeNull(); // NO session minted into the victim's account
    const page = await env.DB.prepare("SELECT instant_grant FROM booth_pages WHERE handoff_token=?")
      .bind("h_atk").first<{ instant_grant: number }>();
    expect(page!.instant_grant).toBe(0); // grant was never set for a pre-existing email
  });

  it("threads subscription id + yearly plan into the page when the return path wins the race", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug, handoff_token, stripe_session_id, expires_at, created_at) VALUES (?,?,?,?,?)"
    ).bind("sam", "h_2", "cs_3", now + 3600_000, now).run();

    retrieve.mockResolvedValue({
      id: "cs_3",
      payment_status: "paid",
      subscription: "sub_year",
      metadata: { handoff_token: "h_2", slug: "sam", plan: "yearly" },
      customer_details: { email: "sam@example.com" },
    });

    await ownerFromCheckoutSession(env as any, "cs_3");
    const page = await env.DB.prepare("SELECT stripe_subscription_id, expires_at FROM booth_pages WHERE slug=?")
      .bind("sam").first<{ stripe_subscription_id: string; expires_at: number }>();
    // Without the fix these would be NULL / a 38-day monthly window while Stripe bills yearly.
    expect(page!.stripe_subscription_id).toBe("sub_year");
    expect(page!.expires_at).toBeGreaterThan(now + 300 * 86400000); // yearly expiry, not monthly
    const purchase = await env.DB.prepare("SELECT amount_cents FROM purchases WHERE stripe_session_id=?")
      .bind("cs_3").first<{ amount_cents: number }>();
    expect(purchase!.amount_cents).toBe(5000);
  });

  it("backfills a missing subscription id when the webhook replays after a subscription-less first provision", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug, handoff_token, stripe_session_id, expires_at, created_at) VALUES (?,?,?,?,?)"
    ).bind("kai", "h_3", "cs_4", now + 3600_000, now).run();

    // Return path wins the race but Stripe hasn't populated session.subscription yet.
    retrieve.mockResolvedValue({
      id: "cs_4", payment_status: "paid",
      metadata: { handoff_token: "h_3", slug: "kai", plan: "monthly" },
      customer_details: { email: "kai@example.com" },
    });
    await ownerFromCheckoutSession(env as any, "cs_4");
    let page = await env.DB.prepare("SELECT stripe_subscription_id FROM booth_pages WHERE slug=?").bind("kai").first<{ stripe_subscription_id: string | null }>();
    expect(page!.stripe_subscription_id).toBeNull();

    // Webhook fires next (always calls provisionFromCheckout) — now the id is present → replay backfill.
    const res = await provisionFromCheckout(env as any, {
      id: "cs_4", customerEmail: "kai@example.com", handoffToken: "h_3", slug: "kai",
      subscriptionId: "sub_late", plan: "monthly",
    });
    expect(res.outcome).toBe("replay");
    page = await env.DB.prepare("SELECT stripe_subscription_id FROM booth_pages WHERE slug=?").bind("kai").first<{ stripe_subscription_id: string | null }>();
    expect(page!.stripe_subscription_id).toBe("sub_late");
  });

  it("stamps tos_accepted_at on first provision and never overwrites it on a later purchase", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug, handoff_token, stripe_session_id, expires_at, created_at) VALUES (?,?,?,?,?)"
    ).bind("first", "h_a", "cs_a", now + 3600_000, now).run();
    await provisionFromCheckout(env as any, {
      id: "cs_a", customerEmail: "buyer@example.com", handoffToken: "h_a", slug: "first", plan: "monthly",
    });
    const u1 = await env.DB.prepare("SELECT tos_accepted_at FROM users WHERE email=?")
      .bind("buyer@example.com").first<{ tos_accepted_at: number | null }>();
    expect(u1!.tos_accepted_at).toBeGreaterThan(0); // consent proven at publish time

    // Pin a sentinel so a lost first-consent-wins guard would be visible: a second
    // purchase by the same buyer must NOT re-stamp over the original agreement time.
    await env.DB.prepare("UPDATE users SET tos_accepted_at=? WHERE email=?").bind(1000, "buyer@example.com").run();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug, handoff_token, stripe_session_id, expires_at, created_at) VALUES (?,?,?,?,?)"
    ).bind("second", "h_b", "cs_b", now + 3600_000, now).run();
    await provisionFromCheckout(env as any, {
      id: "cs_b", customerEmail: "buyer@example.com", handoffToken: "h_b", slug: "second", plan: "monthly",
    });
    const u2 = await env.DB.prepare("SELECT tos_accepted_at FROM users WHERE email=?")
      .bind("buyer@example.com").first<{ tos_accepted_at: number }>();
    expect(u2!.tos_accepted_at).toBe(1000);
  });
});
