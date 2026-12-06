import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../../../src/lib/stripe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/lib/stripe")>()),
  stripeClient: vi.fn(() => ({
    webhooks: {
      constructEventAsync: async (body: string) => JSON.parse(body),
    },
  })),
}));

// Mock the email module so no real network calls happen in tests.
vi.mock("../../../src/lib/email", () => ({ sendClaimEmail: vi.fn(async () => {}) }));

import { POST } from "../../../src/pages/api/webhooks/stripe";
import { stripeClient } from "../../../src/lib/stripe";
import { sendClaimEmail } from "../../../src/lib/email";

function event(type: string, obj: unknown) {
  const request = new Request("https://stallco.de/api/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": "test" },
    // Real Stripe sessions always carry payment_status; default the fixtures to settled.
    body: JSON.stringify({ type, data: { object: { payment_status: "paid", ...(obj as object) } } }),
  });
  return { request, locals: { runtime: { env } } } as any;
}

describe("POST /api/webhooks/stripe", () => {
  beforeEach(async () => {
    for (const t of ["magic_link_tokens","purchases","link_blocks","booth_pages","slug_reservations","users","paid_unfulfilled"]) {
      await env.DB.exec(`DELETE FROM ${t}`);
    }
    vi.mocked(sendClaimEmail).mockClear();
    const now = Date.now();
    await env.DB.prepare("INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)")
      .bind("jordan", "tok-1", "cs_1", now + 86400000, now).run();
    await env.KV.put("handoff:tok-1", JSON.stringify({ name: "J", tagline: "", avatarUrl: null, links: [] }));
  });

  it("does not provision a checkout that completed unpaid (delayed payment method)", async () => {
    const res = await POST(event("checkout.session.completed", {
      id: "cs_1", payment_status: "unpaid", customer_details: { email: "j@x.co" },
      metadata: { handoff_token: "tok-1", slug: "jordan" },
    }));
    expect(res.status).toBe(200); // acknowledged, so Stripe does not retry
    expect(await env.DB.prepare("SELECT 1 FROM booth_pages WHERE slug=?").bind("jordan").first()).toBeNull();
    expect(sendClaimEmail).not.toHaveBeenCalled();
  });

  it("provisions when the delayed payment later succeeds", async () => {
    const session = { id: "cs_1", customer_details: { email: "j@x.co" }, metadata: { handoff_token: "tok-1", slug: "jordan" } };
    await POST(event("checkout.session.completed", { ...session, payment_status: "unpaid" }));
    await POST(event("checkout.session.async_payment_succeeded", { ...session, payment_status: "paid" }));
    const page = await env.DB.prepare("SELECT status FROM booth_pages WHERE slug=?").bind("jordan").first<{ status: string }>();
    expect(page?.status).toBe("active");
    expect(sendClaimEmail).toHaveBeenCalledTimes(1);
  });

  it("provisions on checkout.session.completed", async () => {
    const res = await POST(event("checkout.session.completed", {
      id: "cs_1", customer_details: { email: "j@x.co" },
      metadata: { handoff_token: "tok-1", slug: "jordan" },
    }));
    expect(res.status).toBe(200);
    const page = await env.DB.prepare("SELECT status FROM booth_pages WHERE slug=?").bind("jordan").first<{ status: string }>();
    expect(page?.status).toBe("active");

    // A magic_link_tokens row must have been created for the provisioned user.
    const tokenRow = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM magic_link_tokens").first<{ cnt: number }>();
    expect(tokenRow?.cnt).toBe(1);

    // sendClaimEmail must have been called exactly once.
    expect(sendClaimEmail).toHaveBeenCalledOnce();
  });

  it("passes the provisioned saved QR look to claim-email delivery", async () => {
    await env.KV.put("handoff:tok-1", JSON.stringify({
      name: "J",
      tagline: "",
      avatarUrl: null,
      links: [],
      qrDark: "#1a2b4a",
      qrLight: "#faf6ed",
    }));

    const res = await POST(event("checkout.session.completed", {
      id: "cs_1",
      customer_details: { email: "j@x.co" },
      metadata: { handoff_token: "tok-1", slug: "jordan" },
    }));

    expect(res.status).toBe(200);
    expect(vi.mocked(sendClaimEmail).mock.lastCall?.[5]).toEqual({
      qrStyle: null,
      qrDark: "#1a2b4a",
      qrLight: "#faf6ed",
      qrLogoKey: null,
    });
  });

  it("does not resend on replay — only one token and one email on duplicate delivery", async () => {
    const payload = {
      id: "cs_1", customer_details: { email: "j@x.co" },
      metadata: { handoff_token: "tok-1", slug: "jordan" },
    };

    // First delivery: provisions normally.
    await POST(event("checkout.session.completed", payload));

    // Second delivery (Stripe retry): idempotency guard returns replay, must NOT create another token or email.
    await POST(event("checkout.session.completed", payload));

    const tokenRow = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM magic_link_tokens").first<{ cnt: number }>();
    expect(tokenRow?.cnt).toBe(1);

    expect(sendClaimEmail).toHaveBeenCalledTimes(1);
  });

  it("releases the reservation on checkout.session.expired", async () => {
    const res = await POST(event("checkout.session.expired", {
      id: "cs_1", metadata: { handoff_token: "tok-1", slug: "jordan" },
    }));
    expect(res.status).toBe(200);
    const resv = await env.DB.prepare("SELECT 1 FROM slug_reservations WHERE handoff_token=?").bind("tok-1").first();
    expect(resv).toBeNull();
  });

  it("returns 400 and creates no DB rows on a bad signature", async () => {
    // Override for this one test: constructEventAsync rejects, simulating a real bad-signature rejection.
    vi.mocked(stripeClient).mockImplementationOnce(() => ({
      webhooks: {
        constructEventAsync: async () => {
          throw new Error("No signatures found matching the expected signature for payload.");
        },
      },
    }) as any);

    const request = new Request("https://stallco.de/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": "bad-sig-xyz" },
      body: JSON.stringify({ type: "checkout.session.completed", data: { object: {
        id: "cs_bad_sig_999",
        customer_details: { email: "bad@example.com" },
        metadata: { handoff_token: "tok-bad-sig", slug: "badsig-slug" },
      } } }),
    });
    const ctx = { request, locals: { runtime: { env } } } as any;
    const res = await POST(ctx);

    expect(res.status).toBe(400);
    const page = await env.DB.prepare("SELECT 1 FROM booth_pages WHERE slug=?").bind("badsig-slug").first();
    expect(page).toBeNull();
    const purchase = await env.DB.prepare("SELECT 1 FROM purchases WHERE stripe_session_id=?").bind("cs_bad_sig_999").first();
    expect(purchase).toBeNull();
  });

});

describe("subscription lifecycle events", () => {
  async function seedSubPage(id: string, slug: string, status: string, expiresAt: number, subId: string) {
    const now = Date.now();
    await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)").bind("u9", "s@x.co", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)"
    ).bind(id, "u9", slug, status, expiresAt, subId, now, now).run();
  }

  it("invoice.paid slides expires_at past the line period end", async () => {
    await seedSubPage("sp1", "renewer", "active", Date.now() + 86400000, "sub_r1");
    const periodEnd = Math.floor((Date.now() + 31 * 86400000) / 1000);
    const res = await POST(event("invoice.paid", {
      subscription: "sub_r1",
      lines: { data: [{ period: { end: periodEnd } }] },
    }));
    expect(res.status).toBe(200);
    const page = await env.DB.prepare("SELECT expires_at FROM booth_pages WHERE id='sp1'").first<{ expires_at: number }>();
    expect(page?.expires_at).toBeGreaterThan(periodEnd * 1000);
  });

  it("customer.subscription.deleted lapses the page to read_only", async () => {
    await seedSubPage("sp2", "quitter", "active", Date.now() + 300 * 86400000, "sub_q1");
    const res = await POST(event("customer.subscription.deleted", { id: "sub_q1" }));
    expect(res.status).toBe(200);
    const page = await env.DB.prepare("SELECT status, expires_at FROM booth_pages WHERE id='sp2'").first<{ status: string; expires_at: number }>();
    expect(page?.status).toBe("read_only");
    expect(page?.expires_at).toBeLessThanOrEqual(Date.now());
  });
});
