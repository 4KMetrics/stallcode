import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock at the stripe module boundary: the endpoint calls
// stripeClient(env).subscriptions.update. vi.hoisted so `update` exists when the
// hoisted vi.mock factory runs (mirrors billing-portal.test.ts).
const { update } = vi.hoisted(() => ({ update: vi.fn(async () => ({ current_period_end: 1893456000 })) }));
vi.mock("../../src/lib/stripe", async (orig) => ({
  ...(await orig<any>()),
  stripeClient: () => ({ subscriptions: { update } }),
}));

import { POST } from "../../src/pages/api/cancel-subscription";
import { createSession } from "../../src/lib/auth";

const SECRET = "test-hmac-secret-do-not-use-in-prod";

async function seedOwner(subId: string | null) {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)"
  ).bind("p1", "u1", "jordan", "active", now + 1e10, subId, now, now).run();
}
function ctx(cookie: string, query = "") {
  return { request: new Request(`https://stallco.de/api/cancel-subscription${query}`, { method: "POST", headers: { cookie: `__Host-session=${cookie}` } }) } as any;
}
async function seedPage(id: string, userId: string, slug: string, subId: string | null) {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)"
  ).bind(id, userId, slug, "active", now + 1e10, subId, now, now).run();
}

describe("POST /api/cancel-subscription", () => {
  beforeEach(async () => {
    update.mockClear();
    update.mockResolvedValue({ current_period_end: 1893456000 });
    for (const t of ["booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("rejects unauthenticated (401)", async () => {
    await seedOwner("sub_1");
    expect((await POST(ctx("garbage"))).status).toBe(401);
    expect(update).not.toHaveBeenCalled();
  });

  it("404 when the user has no subscription (e.g. a comp shop)", async () => {
    await seedOwner(null);
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie));
    expect(res.status).toBe(404);
    expect(update).not.toHaveBeenCalled();
  });

  it("cancels at period end for the signed-in subscriber", async () => {
    await seedOwner("sub_1");
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie));
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.ok).toBe(true);
    expect(body.current_period_end).toBe(1893456000);
    expect(update).toHaveBeenCalledWith("sub_1", { cancel_at_period_end: true });
  });

  it("records the scheduled cancel (cancel_reason='user') so the dashboard survives reload", async () => {
    await seedOwner("sub_1");
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT cancel_reason, status FROM booth_pages WHERE id='p1'")
      .first<{ cancel_reason: string | null; status: string }>();
    expect(row?.cancel_reason).toBe("user");
    expect(row?.status).toBe("active"); // still active — cancels at period END, not now
  });

  it("503 (never a bare 502) when Stripe genuinely fails", async () => {
    await seedOwner("sub_1");
    update.mockRejectedValueOnce(new Error("stripe down"));
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie));
    expect(res.status).toBe(503);
  });

  it("idempotent 200 for an orphaned sub (resource_missing) — marks cancel_reason, doesn't 502", async () => {
    // Root cause of the prod 502s: booths provisioned on the pre-migration Stripe
    // account carry sub ids that don't exist on the new account. Cancelling has
    // nothing to bill, so it's already done — return ok, don't scare the vendor.
    await seedOwner("sub_orphan");
    update.mockRejectedValueOnce(Object.assign(new Error("No such subscription"), { code: "resource_missing" }));
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie));
    expect(res.status).toBe(200);
    expect((await res.json() as any).ok).toBe(true);
    const row = await env.DB.prepare("SELECT cancel_reason FROM booth_pages WHERE id='p1'").first<{ cancel_reason: string | null }>();
    expect(row?.cancel_reason).toBe("user");
  });

  // Multi-booth: cancel the subscription of the booth the dashboard is showing
  // (?b=), and never a booth the caller doesn't own.
  it("cancels the selected booth's subscription, not the default one", async () => {
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", Date.now()).run();
    await seedPage("p1", "u1", "jordan", "sub_1"); // default
    await seedPage("p2", "u1", "second", "sub_2");
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, "?b=p2"));
    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledWith("sub_2", { cancel_at_period_end: true });
  });

  it("falls back to the owner's default subscription for a ?b they don't own", async () => {
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?),(?,?,?)").bind("u1", "j@x.co", Date.now(), "u2", "k@x.co", Date.now()).run();
    await seedPage("p1", "u1", "jordan", "sub_1"); // u1 default
    await seedPage("p3", "u2", "kim", "sub_3");     // foreign
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, "?b=p3"));
    expect(res.status).toBe(200);
    // Cancelled u1's own sub, never touched the foreign sub_3.
    expect(update).toHaveBeenCalledWith("sub_1", { cancel_at_period_end: true });
    expect(update).not.toHaveBeenCalledWith("sub_3", expect.anything());
  });
});
