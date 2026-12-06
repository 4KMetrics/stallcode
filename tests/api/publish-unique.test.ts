import { env, createExecutionContext } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// C1 minor: a concurrent LIVE reservation collides on the slug PRIMARY KEY (the
// conditional INSERT's WHERE NOT EXISTS only covers booth_pages/tombstones), so D1
// throws UNIQUE. The route must catch it → expire the orphaned session + 409 "slug
// taken", not 500. isSlugAvailable is mocked → true so we reach the INSERT with a
// live reservation already present (the real read-then-insert can't interleave in one thread).
const { expire } = vi.hoisted(() => ({ expire: vi.fn(async () => ({})) }));
vi.mock("../../src/lib/stripe", () => ({
  createBoothCheckout: vi.fn(async (_env: unknown, slug: string) => ({ id: `cs_test_${slug}`, url: `https://checkout.stripe.test/${slug}` })),
  stripeClient: vi.fn(() => ({ checkout: { sessions: { expire } } })),
}));
vi.mock("../../src/lib/slug", async (orig) => ({
  ...(await orig<typeof import("../../src/lib/slug")>()),
  isSlugAvailable: vi.fn(async () => true),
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

describe("POST /api/publish — UNIQUE collision on live reservation", () => {
  beforeEach(async () => {
    expire.mockClear();
    for (const t of ["booth_pages", "slug_reservations", "slug_tombstones"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("409 + expires the orphaned session when a live reservation collides on the slug PK", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind("jordan", "tok-other", "cs_other", now + 31 * 60 * 1000, now).run();

    const res = await POST(makeCtx({ slug: "jordan", snapshot: { name: "J", tagline: "", avatarUrl: null, links: [] } }));
    const json: any = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toBe("slug taken");
    expect(expire).toHaveBeenCalledWith("cs_test_jordan");

    // The pre-existing (winning) reservation is untouched.
    const row = await env.DB.prepare("SELECT handoff_token FROM slug_reservations WHERE slug='jordan'").first<{ handoff_token: string }>();
    expect(row?.handoff_token).toBe("tok-other");
  });
});
