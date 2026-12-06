import { env, createExecutionContext } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// C1 minor: per-IP publish rate limit (10/hour) so the open pay-first endpoint can't
// be scripted to squat slugs + mint Stripe sessions for free.
vi.mock("../../src/lib/stripe", () => ({
  createBoothCheckout: vi.fn(async (_env: unknown, slug: string, token: string) => ({
    id: `cs_${slug}`, url: `https://checkout.stripe.test/${token}`,
  })),
  stripeClient: vi.fn(() => ({ checkout: { sessions: { expire: vi.fn(async () => ({})) } } })),
}));

import { POST } from "../../src/pages/api/publish";

function makeCtx(body: unknown, ip: string) {
  const request = new Request("https://stallco.de/api/publish", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify(body),
  });
  return { request, locals: { runtime: { env, ctx: createExecutionContext() } } } as any;
}

describe("POST /api/publish — per-IP rate limit", () => {
  beforeEach(async () => {
    for (const t of ["booth_pages", "slug_reservations", "slug_tombstones"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("allows 10 publishes/hour from one IP then 429s the 11th", async () => {
    const ip = "203.0.113.7"; // distinct IP so the KV counter starts fresh
    for (let i = 0; i < 10; i++) {
      const res = await POST(makeCtx({ slug: `stall-${i}`, snapshot: { name: "S", tagline: "", avatarUrl: null, links: [] } }, ip));
      expect(res.status).toBe(200);
    }
    const blocked = await POST(makeCtx({ slug: "stall-10", snapshot: { name: "S", tagline: "", avatarUrl: null, links: [] } }, ip));
    const json: any = await blocked.json();
    expect(blocked.status).toBe(429);
    expect(json.error).toMatch(/too many/i);

    // The blocked publish reserved nothing.
    const resv = await env.DB.prepare("SELECT * FROM slug_reservations WHERE slug='stall-10'").first();
    expect(resv).toBeNull();
  });
});
