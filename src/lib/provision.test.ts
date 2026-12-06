import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { provisionFromCheckout } from "./provision";
import { kvPageKey } from "./render";

const SESSION = {
  id: "cs_test_123",
  customerEmail: "jordan@example.com",
  handoffToken: "tok-abc",
  slug: "jordan",
  subscriptionId: "sub_123",
  plan: "monthly" as const,
};

async function seedReservation() {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
  ).bind("jordan", "tok-abc", "cs_test_123", now + 86400000, now).run();
  await env.KV.put(
    "handoff:tok-abc",
    JSON.stringify({ name: "Jordan's Candle Co.", tagline: "Brooklyn", avatarUrl: null,
      links: [{ title: "Etsy", url: "https://etsy.com/shop/jordan" }] })
  );
}

describe("provisionFromCheckout", () => {
  beforeEach(async () => {
    for (const t of ["purchases","link_blocks","booth_pages","slug_reservations","paid_unfulfilled","users"]) {
      await env.DB.exec(`DELETE FROM ${t}`);
    }
    await env.KV.delete("handoff:tok-abc");
  });

  it("creates user, active page, purchase; deletes reservation; writes KV blob; inserts links", async () => {
    await seedReservation();
    const res = await provisionFromCheckout(env, SESSION);
    expect(res.outcome).toBe("provisioned");

    const page = await env.DB.prepare("SELECT * FROM booth_pages WHERE slug=?").bind("jordan").first();
    expect(page?.status).toBe("active");
    expect(page?.stripe_subscription_id).toBe("sub_123");
    // monthly plan: expires ~31d + 7d grace out (not the old 1-year window)
    const expiresAt = page?.expires_at as number;
    expect(expiresAt).toBeGreaterThan(Date.now() + 30 * 86400000);
    expect(expiresAt).toBeLessThan(Date.now() + 45 * 86400000);
    const purchase = await env.DB.prepare("SELECT * FROM purchases WHERE stripe_session_id=?").bind("cs_test_123").first();
    expect(purchase?.amount_cents).toBe(499);
    const resv = await env.DB.prepare("SELECT * FROM slug_reservations WHERE slug=?").bind("jordan").first();
    expect(resv).toBeNull();
    const links = await env.DB.prepare("SELECT COUNT(*) AS c FROM link_blocks").first<{c:number}>();
    expect(links?.c).toBe(1);
    const blob = await env.KV.get(kvPageKey("jordan"));
    expect(blob).toContain("Jordan");
  });

  // Money path: a payment block published through checkout must survive as a
  // {type,handle} row and render a built payment href — never a stored URL.
  it("provisions a payment block from the handoff snapshot ({type,handle} + built href)", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind("jordan", "tok-abc", "cs_test_123", now + 86400000, now).run();
    await env.KV.put("handoff:tok-abc", JSON.stringify({
      name: "Jordan", tagline: "", avatarUrl: null,
      links: [{ type: "stripe", handle: "https://buy.stripe.com/live_abc-123" }],
    }));

    const res = await provisionFromCheckout(env, SESSION);
    expect(res.outcome).toBe("provisioned");

    const row = await env.DB.prepare("SELECT type, payload FROM link_blocks").first<{ type: string; payload: string }>();
    expect(row?.type).toBe("stripe");
    expect(JSON.parse(row!.payload)).toEqual({ type: "stripe", handle: "live_abc-123" });
    const blob = await env.KV.get(kvPageKey("jordan"));
    expect(blob).toContain('href="https://buy.stripe.com/live_abc-123"');
  });

  it("drops a test-mode handoff payment while preserving a valid sibling", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind("jordan", "tok-abc", "cs_test_123", now + 86400000, now).run();
    await env.KV.put("handoff:tok-abc", JSON.stringify({
      name: "Jordan", tagline: "", avatarUrl: null,
      links: [
        { type: "stripe", handle: "https://buy.stripe.com/test_anything" },
        { type: "venmo", handle: "jordan" },
      ],
    }));

    expect((await provisionFromCheckout(env, SESSION)).outcome).toBe("provisioned");
    const rows = await env.DB.prepare(
      "SELECT type, payload FROM link_blocks ORDER BY position",
    ).all<{ type: string; payload: string }>();
    expect(rows.results).toEqual([{
      type: "venmo",
      payload: JSON.stringify({ type: "venmo", handle: "jordan" }),
    }]);
    const blob = await env.KV.get(kvPageKey("jordan"));
    expect(blob).toContain('href="https://venmo.com/u/jordan"');
    expect(blob).not.toContain("test_anything");
  });

  it("drops invalid rows and duplicate contacts while provisioning the first valid contact", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind("jordan", "tok-abc", "cs_test_123", now + 86400000, now).run();
    await env.KV.put("handoff:tok-abc", JSON.stringify({
      name: "Jordan", tagline: "", avatarUrl: null,
      links: [
        { title: "bad", url: "javascript:alert(1)" },
        { type: "contact", name: "", phone: "4255550123" },
        { type: "contact", name: "  First  ", phone: "  (425) 555-0123  " },
        { type: "contact", name: "Second", email: "second@example.com" },
        { title: "Shop", url: "https://example.com/shop" },
      ],
    }));

    expect((await provisionFromCheckout(env, SESSION)).outcome).toBe("provisioned");
    const rows = await env.DB.prepare(
      "SELECT type, payload FROM link_blocks ORDER BY position",
    ).all<{ type: string; payload: string }>();
    expect(rows.results.map((row) => ({
      type: row.type,
      payload: JSON.parse(row.payload),
    }))).toEqual([
      {
        type: "contact",
        payload: { type: "contact", name: "First", phone: "(425) 555-0123" },
      },
      {
        type: "link",
        payload: { title: "Shop", url: "https://example.com/shop" },
      },
    ]);
  });

  it("stores the email lowercased and grants instant-login only for a brand-new account", async () => {
    await seedReservation();
    const res = await provisionFromCheckout(env, { ...SESSION, customerEmail: "Jordan@Example.COM" });
    expect(res.outcome).toBe("provisioned");
    // Email normalized on write (so OTP/OAuth login and deletion reliably match).
    const user = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind("jordan@example.com").first();
    expect(user).not.toBeNull();
    const page = await env.DB.prepare("SELECT instant_grant FROM booth_pages WHERE slug=?").bind("jordan").first<{ instant_grant: number }>();
    expect(page?.instant_grant).toBe(1);
  });

  it("does NOT grant instant-login when the email already has an account", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u_prior", "jordan@example.com", now).run();
    await seedReservation();
    await provisionFromCheckout(env, SESSION);
    const page = await env.DB.prepare("SELECT instant_grant, user_id FROM booth_pages WHERE slug=?").bind("jordan").first<{ instant_grant: number; user_id: string }>();
    expect(page?.instant_grant).toBe(0);
    expect(page?.user_id).toBe("u_prior"); // attached to the existing account, but no instant session
  });

  it("is idempotent on replay (same session id)", async () => {
    await seedReservation();
    await provisionFromCheckout(env, SESSION);
    const second = await provisionFromCheckout(env, SESSION);
    expect(second.outcome).toBe("replay");
    const count = await env.DB.prepare("SELECT COUNT(*) AS c FROM purchases").first<{ c: number }>();
    expect(count?.c).toBe(1);
  });

  it("routes to paid_unfulfilled when the reservation is missing (never auto-create from metadata.slug)", async () => {
    const res = await provisionFromCheckout(env, SESSION);
    expect(res.outcome).toBe("paid_unfulfilled");
    const pu = await env.DB.prepare("SELECT * FROM paid_unfulfilled WHERE stripe_session_id=?").bind("cs_test_123").first();
    expect(pu?.status).toBe("needs_manual_resolution");
    const page = await env.DB.prepare("SELECT * FROM booth_pages WHERE slug=?").bind("jordan").first();
    expect(page).toBeNull();
  });

  it("sets status awaiting_handoff when KV snapshot is gone but reservation exists", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind("jordan", "tok-abc", "cs_test_123", now + 86400000, now).run();
    // no KV snapshot
    const res = await provisionFromCheckout(env, SESSION);
    expect(res.outcome).toBe("provisioned");
    const page = await env.DB.prepare("SELECT status FROM booth_pages WHERE slug=?").bind("jordan").first<{ status: string }>();
    expect(page?.status).toBe("awaiting_handoff");
  });

  it("treats corrupt KV snapshot as missing: provisions with awaiting_handoff, never throws", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind("jordan", "tok-abc", "cs_test_123", now + 86400000, now).run();
    await env.KV.put("handoff:tok-abc", "{ this is not json");
    const res = await provisionFromCheckout(env, SESSION);
    expect(res.outcome).toBe("provisioned");
    const page = await env.DB.prepare("SELECT status FROM booth_pages WHERE slug=?").bind("jordan").first<{ status: string }>();
    expect(page?.status).toBe("awaiting_handoff");
  });

  it("paid_unfulfilled insert is idempotent on retry (same session id, no reservation)", async () => {
    // First call: no reservation → paid_unfulfilled row inserted
    const res1 = await provisionFromCheckout(env, SESSION);
    expect(res1.outcome).toBe("paid_unfulfilled");
    // Second call (Stripe retry): no reservation still → INSERT OR IGNORE, no throw
    const res2 = await provisionFromCheckout(env, SESSION);
    expect(res2.outcome).toBe("paid_unfulfilled");
    // Only one row should exist despite two calls
    const count = await env.DB.prepare("SELECT COUNT(*) AS c FROM paid_unfulfilled WHERE stripe_session_id=?").bind("cs_test_123").first<{ c: number }>();
    expect(count?.c).toBe(1);
  });

  it("handles concurrent replay: idempotency guard catches the race winner's row and returns replay", async () => {
    await seedReservation();
    // Let the first call complete (race winner)
    await provisionFromCheckout(env, SESSION);
    // Seed the reservation again so the second call can find it (the first deleted it; simulate new reservation for same session)
    // In the real race, the guard fires before the batch. Simulate by calling again with same session id.
    const res = await provisionFromCheckout(env, SESSION);
    expect(res.outcome).toBe("replay");
    const count = await env.DB.prepare("SELECT COUNT(*) AS c FROM purchases WHERE stripe_session_id=?").bind("cs_test_123").first<{ c: number }>();
    expect(count?.c).toBe(1);
  });

  it("backfills the subscription id on the UNIQUE-catch replay path (concurrent race: sub-less winner committed first)", async () => {
    // Simulate the TOCTOU window: the /checkout/return winner (no sub id) already
    // committed its row, but left NO purchases row visible to our guard read yet.
    // We seed that half-state, then provision with the sub id — the batch must lose
    // on UNIQUE(handoff_token) and fall into the catch, which must still backfill.
    await seedReservation();
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u_win", "jordan@example.com", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,handoff_token,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind("p_win", "u_win", "jordan", "active", now + 86400000, "tok-abc", null, now, now).run();

    const res = await provisionFromCheckout(env, SESSION); // SESSION.subscriptionId = "sub_123"
    expect(res.outcome).toBe("replay"); // lost the batch on UNIQUE, did not double-insert
    const page = await env.DB.prepare("SELECT stripe_subscription_id FROM booth_pages WHERE handoff_token=?")
      .bind("tok-abc").first<{ stripe_subscription_id: string | null }>();
    expect(page?.stripe_subscription_id).toBe("sub_123"); // catch path backfilled
  });
});

// "Your look" (plan-feat-look-step.md Task 5): /api/publish already ran the
// founder-invariant gate and wrote the VALIDATED qrStyle/qrDark/qrLight/qrLogoKey
// into the KV snapshot — provision.ts only needs a cheap shape check (never a
// decode/R2 re-check; see the Snapshot type's own comment for why), and must
// never crash on a malformed value.
describe("provisionFromCheckout — QR look pass-through", () => {
  beforeEach(async () => {
    for (const t of ["purchases", "link_blocks", "booth_pages", "slug_reservations", "users"]) {
      await env.DB.exec(`DELETE FROM ${t}`);
    }
    await env.KV.delete("handoff:tok-abc");
  });

  it("persists a validated custom color pair and returns the same look for paid delivery", async () => {
    await seedReservation();
    await env.KV.put("handoff:tok-abc", JSON.stringify({
      name: "Jordan", tagline: "", avatarUrl: null, links: [],
      qrDark: "#1a2b4a", qrLight: "#faf6ed",
    }));
    const res = await provisionFromCheckout(env, SESSION);
    expect(res).toMatchObject({
      outcome: "provisioned",
      qrLook: { qrStyle: null, qrDark: "#1a2b4a", qrLight: "#faf6ed", qrLogoKey: null },
    });
    const page = await env.DB.prepare("SELECT qr_dark, qr_light, qr_style, qr_logo_key FROM booth_pages WHERE slug=?")
      .bind("jordan").first<{ qr_dark: string; qr_light: string; qr_style: string | null; qr_logo_key: string | null }>();
    expect(page?.qr_dark).toBe("#1a2b4a");
    expect(page?.qr_light).toBe("#faf6ed");
    expect(page?.qr_style).toBeNull();
    expect(page?.qr_logo_key).toBeNull();
  });

  it("copies a validated logo_key from the snapshot onto booth_pages", async () => {
    await seedReservation();
    await env.KV.put("handoff:tok-abc", JSON.stringify({
      name: "Jordan", tagline: "", avatarUrl: null, links: [],
      qrLogoKey: "oneshot-pending/abc.png",
    }));
    const res = await provisionFromCheckout(env, SESSION);
    expect(res.outcome).toBe("provisioned");
    const page = await env.DB.prepare("SELECT qr_logo_key FROM booth_pages WHERE slug=?")
      .bind("jordan").first<{ qr_logo_key: string | null }>();
    expect(page?.qr_logo_key).toBe("oneshot-pending/abc.png");
  });

  it("defaults to NULL (plain) when the snapshot carries no look fields at all", async () => {
    await seedReservation();
    await env.KV.put("handoff:tok-abc", JSON.stringify({ name: "Jordan", tagline: "", avatarUrl: null, links: [] }));
    const res = await provisionFromCheckout(env, SESSION);
    expect(res.outcome).toBe("provisioned");
    const page = await env.DB.prepare("SELECT qr_dark, qr_light, qr_style, qr_logo_key FROM booth_pages WHERE slug=?")
      .bind("jordan").first<{ qr_dark: string | null; qr_light: string | null; qr_style: string | null; qr_logo_key: string | null }>();
    expect(page?.qr_dark).toBeNull();
    expect(page?.qr_light).toBeNull();
    expect(page?.qr_style).toBeNull();
    expect(page?.qr_logo_key).toBeNull();
  });

  it("never crashes on a malformed (non-string) look field — degrades to NULL", async () => {
    await seedReservation();
    await env.KV.put("handoff:tok-abc", JSON.stringify({
      name: "Jordan", tagline: "", avatarUrl: null, links: [],
      qrDark: 12345, qrLight: { not: "a string" }, qrLogoKey: ["array"],
    }));
    const res = await provisionFromCheckout(env, SESSION);
    expect(res.outcome).toBe("provisioned"); // never blocked provisioning
    const page = await env.DB.prepare("SELECT qr_dark, qr_light, qr_logo_key FROM booth_pages WHERE slug=?")
      .bind("jordan").first<{ qr_dark: string | null; qr_light: string | null; qr_logo_key: string | null }>();
    expect(page?.qr_dark).toBeNull();
    expect(page?.qr_light).toBeNull();
    expect(page?.qr_logo_key).toBeNull();
  });
});

import { applyInvoicePaid, applySubscriptionDeleted, RENEW_GRACE_MS } from "./provision";

async function seedPage(id: string, slug: string, status: string, expiresAt: number, subId: string | null) {
  const now = Date.now();
  await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)"
  ).bind(id, "u1", slug, status, expiresAt, subId, now, now).run();
}

describe("applyInvoicePaid", () => {
  beforeEach(async () => {
    for (const t of ["purchases", "link_blocks", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("slides expires_at to period end + grace on an active page", async () => {
    await seedPage("p1", "jordan", "active", Date.now() + 86400000, "sub_123");
    const periodEnd = Date.now() + 31 * 86400000;
    await applyInvoicePaid(env, "sub_123", periodEnd);
    const page = await env.DB.prepare("SELECT expires_at, status FROM booth_pages WHERE id='p1'").first<{ expires_at: number; status: string }>();
    expect(page?.expires_at).toBe(periodEnd + RENEW_GRACE_MS);
    expect(page?.status).toBe("active");
  });

  it("reactivates a read_only (lapsed) page when payment recovers", async () => {
    await seedPage("p2", "sam", "read_only", Date.now() - 86400000, "sub_456");
    await applyInvoicePaid(env, "sub_456", Date.now() + 31 * 86400000);
    const page = await env.DB.prepare("SELECT status FROM booth_pages WHERE id='p2'").first<{ status: string }>();
    expect(page?.status).toBe("active");
  });

  it("never revives an archived page and ignores unknown subscription ids", async () => {
    await seedPage("p3", "old", "archived", Date.now() - 200 * 86400000, "sub_789");
    await applyInvoicePaid(env, "sub_789", Date.now() + 31 * 86400000);
    await applyInvoicePaid(env, "sub_unknown", Date.now() + 31 * 86400000);
    const page = await env.DB.prepare("SELECT status FROM booth_pages WHERE id='p3'").first<{ status: string }>();
    expect(page?.status).toBe("archived");
  });
});

describe("applySubscriptionDeleted", () => {
  beforeEach(async () => {
    for (const t of ["purchases", "link_blocks", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("lapses an active page immediately (read_only, expired now)", async () => {
    await seedPage("p1", "jordan", "active", Date.now() + 300 * 86400000, "sub_123");
    const now = Date.now();
    await applySubscriptionDeleted(env, "sub_123", now);
    const page = await env.DB.prepare("SELECT status, expires_at FROM booth_pages WHERE id='p1'").first<{ status: string; expires_at: number }>();
    expect(page?.status).toBe("read_only");
    expect(page?.expires_at).toBe(now);
  });

  it("leaves non-active pages untouched (idempotent on replay)", async () => {
    const expired = Date.now() - 86400000;
    await seedPage("p2", "sam", "read_only", expired, "sub_456");
    await applySubscriptionDeleted(env, "sub_456", Date.now());
    const page = await env.DB.prepare("SELECT expires_at FROM booth_pages WHERE id='p2'").first<{ expires_at: number }>();
    expect(page?.expires_at).toBe(expired); // not re-stamped
  });
});
