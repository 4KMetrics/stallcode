import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// 5a/5b: GDPR erasure. deleteUser imports stripeClient from ./stripe (cross-module),
// so mocking that export reaches it — used to assert subscription cancellation.
const { cancel } = vi.hoisted(() => ({ cancel: vi.fn(async () => ({})) }));
vi.mock("../../src/lib/stripe", async (orig) => ({
  ...(await orig<typeof import("../../src/lib/stripe")>()),
  stripeClient: vi.fn(() => ({ subscriptions: { cancel } })),
}));

import { POST } from "../../src/pages/api/admin/delete-user";

const ADMIN = "admin-test-secret";
function ctx(email: string) {
  return { request: new Request("https://stallco.de/api/admin/delete-user", {
    method: "POST",
    headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
    body: JSON.stringify({ email }),
  }) } as any;
}

describe("POST /api/admin/delete-user", () => {
  beforeEach(async () => {
    cancel.mockClear();
    for (const t of ["purchases", "booth_pages", "users", "paid_unfulfilled", "one_shot_purchases"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("5a: redacts a paid_unfulfilled-only email (no users row) and retains the session id", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO paid_unfulfilled (id,stripe_session_id,customer_email,metadata_json,status,created_at) VALUES (?,?,?,?,?,?)"
    ).bind("pu1", "cs_orphan", "ghost@x.co", JSON.stringify({ slug: "ghost" }), "unprovisioned", now).run();

    const res = await POST(ctx("ghost@x.co"));
    expect(res.status).toBe(200);

    const row = await env.DB.prepare("SELECT stripe_session_id, customer_email, metadata_json FROM paid_unfulfilled WHERE id='pu1'")
      .first<{ stripe_session_id: string; customer_email: string | null; metadata_json: string | null }>();
    expect(row?.customer_email).toBeNull();
    expect(row?.metadata_json).toBeNull();
    expect(row?.stripe_session_id).toBe("cs_orphan"); // financial-record skeleton retained
  });

  it("redacts a one-shot buyer who never had an account and deletes their logo", async () => {
    const key = "oneshot-pending/no-account.png";
    await env.QR_ASSETS.put(key, new Uint8Array([1, 2, 3]));
    await env.DB.prepare(
      "INSERT INTO one_shot_purchases (id,stripe_session_id,payment_intent,email,url,sku,refunded,logo_key,created_at) VALUES (?,?,?,?,?,?,0,?,?)"
    ).bind("os-ghost", "cs_os_ghost", "pi_os_ghost", "Buyer@X.co", "https://buyer.example", "one_shot", key, 1).run();

    const res = await POST(ctx("buyer@x.co"));
    expect(res.status).toBe(200);

    const row = await env.DB.prepare("SELECT email, url, logo_key, stripe_session_id FROM one_shot_purchases WHERE id='os-ghost'").first();
    expect(row).toEqual({ email: "", url: "", logo_key: null, stripe_session_id: "cs_os_ghost" });
    expect(await env.QR_ASSETS.get(key)).toBeNull();
  });

  it("5b: cancels an active subscription and deletes the user + page", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "sub@x.co", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)"
    ).bind("p1", "u1", "subber", "active", now + 1e10, "sub_live", now, now).run();

    const res = await POST(ctx("sub@x.co"));
    expect(res.status).toBe(200);

    expect(cancel).toHaveBeenCalledWith("sub_live");
    const u = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE id='u1'").first<{ c: number }>();
    const p = await env.DB.prepare("SELECT COUNT(*) AS c FROM booth_pages WHERE id='p1'").first<{ c: number }>();
    expect(u?.c).toBe(0);
    expect(p?.c).toBe(0);
  });
});
