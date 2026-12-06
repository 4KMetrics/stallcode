import { env, createExecutionContext } from "cloudflare:test";
import { describe, it, expect, vi } from "vitest";

// Cost bound (docs/cost-bounds.md): publish mirrors preview's 32KB body cap so
// a junk multi-MB snapshot can't ride into the KV handoff blob.
vi.mock("../../src/lib/stripe", () => ({
  createBoothCheckout: vi.fn(async (_env: unknown, slug: string, token: string) => ({
    id: `cs_${slug}`, url: `https://checkout.stripe.test/${token}`,
  })),
  stripeClient: vi.fn(() => ({ checkout: { sessions: { expire: vi.fn(async () => ({})) } } })),
}));

import { POST } from "../../src/pages/api/publish";

function makeCtx(rawBody: string) {
  const request = new Request("https://stallco.de/api/publish", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "10.0.0.9" },
    body: rawBody,
  });
  return { request, locals: { runtime: { env, ctx: createExecutionContext() } } } as any;
}

describe("POST /api/publish — 32KB body cap", () => {
  it("413s an oversized body instead of parsing it", async () => {
    const huge = JSON.stringify({ slug: "cap-test", plan: "yearly", snapshot: { name: "x", links: [], junk: "A".repeat(64 * 1024) } });
    const res = await POST(makeCtx(huge));
    expect(res.status).toBe(413);
  });

  it("normal-size bodies pass the cap (may fail later validation, never 413)", async () => {
    const ok = JSON.stringify({ slug: "cap-ok", plan: "yearly", snapshot: { name: "x", links: [] } });
    const res = await POST(makeCtx(ok));
    expect(res.status).not.toBe(413);
  });
});
