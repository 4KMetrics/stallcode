import { env, createExecutionContext } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// tq-3: publish TOCTOU — the availability check passes but the conditional
// reservation INSERT loses the race (changes===0), so the route must 409 AND
// expire the already-created (orphaned) Stripe session.
//
// A single-threaded test can't interleave the real read-then-insert (both hit the
// same tables), so we mock isSlugAvailable → true at the module boundary and seed a
// booth_pages row for the slug: the INSERT's `WHERE NOT EXISTS booth_pages` then
// yields 0 changes, exercising the exact orphaned-session branch. (Deliberate src
// mock — noted because the natural race is untriggerable without it.)
const { expire } = vi.hoisted(() => ({ expire: vi.fn(async () => ({})) }));
vi.mock("../../src/lib/stripe", () => ({
  createBoothCheckout: vi.fn(async (_env, slug) => ({ id: `cs_test_${slug}`, url: `https://checkout.stripe.test/${slug}` })),
  stripeClient: vi.fn(() => ({ checkout: { sessions: { expire } } })),
}));
vi.mock("../../src/lib/slug", async (orig) => ({
  ...(await orig<typeof import("../../src/lib/slug")>()),
  isSlugAvailable: vi.fn(async () => true), // passes the check; the INSERT still loses
}));

import { POST } from "../../src/pages/api/publish";

function makeCtx(body: unknown) {
  const request = new Request("https://stallco.de/api/publish", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { request, locals: { runtime: { env, ctx: createExecutionContext() } } } as any;
}

describe("POST /api/publish TOCTOU", () => {
  beforeEach(async () => {
    expire.mockClear();
    for (const t of ["booth_pages", "slug_reservations", "slug_tombstones", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("409 + expires the orphaned session when the conditional INSERT loses", async () => {
    const now = Date.now();
    // Seed an existing page for the slug so the conditional INSERT finds NOT EXISTS false.
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
    await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind("p1", "u1", "jordan", "active", now + 1e10, now, now).run();

    const res = await POST(makeCtx({ slug: "jordan", snapshot: { name: "J", tagline: "", avatarUrl: null, links: [] } }));
    const json: any = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toBe("slug taken");
    expect(expire).toHaveBeenCalledWith("cs_test_jordan");

    // No reservation was written for the losing publish.
    const resv = await env.DB.prepare("SELECT COUNT(*) AS c FROM slug_reservations WHERE slug='jordan'").first<{ c: number }>();
    expect(resv?.c).toBe(0);
  });
});
