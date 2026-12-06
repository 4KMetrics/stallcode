import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock the helper at the endpoint's boundary (createBillingPortalSession calls
// stripeClient internally, so mocking stripeClient from outside wouldn't reach it).
// vi.hoisted so `portal` exists when the hoisted vi.mock factory runs.
const { portal } = vi.hoisted(() => ({ portal: vi.fn(async (): Promise<string | null> => "https://billing.stripe.test/portal") }));
vi.mock("../../src/lib/stripe", async (orig) => ({
  ...(await orig<any>()),
  createBillingPortalSession: portal,
}));

import { POST } from "../../src/pages/api/billing-portal";
import { createSession } from "../../src/lib/auth";

const SECRET = "test-hmac-secret-do-not-use-in-prod";

async function seedOwner(subId: string | null) {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)"
  ).bind("p1", "u1", "jordan", "active", now + 1e10, subId, now, now).run();
}
function ctx(cookie: string) {
  return { request: new Request("https://stallco.de/api/billing-portal", { method: "POST", headers: { cookie: `__Host-session=${cookie}` } }) } as any;
}

describe("POST /api/billing-portal", () => {
  beforeEach(async () => {
    portal.mockClear();
    for (const t of ["booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("rejects unauthenticated (401)", async () => {
    await seedOwner("sub_1");
    expect((await POST(ctx("garbage"))).status).toBe(401);
    expect(portal).not.toHaveBeenCalled();
  });

  it("returns the portal url for the signed-in subscriber", async () => {
    await seedOwner("sub_1");
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie));
    expect(res.status).toBe(200);
    expect((await res.json() as any).url).toBe("https://billing.stripe.test/portal");
    expect(portal).toHaveBeenCalledWith(expect.anything(), "sub_1");
  });

  it("404 when the user has no subscription (e.g. a comp shop)", async () => {
    await seedOwner(null);
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie));
    expect(res.status).toBe(404);
    expect(portal).not.toHaveBeenCalled();
  });

  it("503 (never a bare 502) when the portal url can't be created — e.g. an orphaned sub", async () => {
    await seedOwner("sub_1");
    portal.mockResolvedValueOnce(null);
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie));
    expect(res.status).toBe(503);
  });
});
