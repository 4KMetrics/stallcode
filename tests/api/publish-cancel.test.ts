import { env, createExecutionContext } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// C1: /api/publish/cancel releases a reservation on abandoned checkout — expires the
// Stripe session and deletes the reservation, but ONLY the one whose handoff_token
// matches (unguessable), so it can't free another buyer's slug.
const { expire } = vi.hoisted(() => ({ expire: vi.fn(async () => ({})) }));
vi.mock("../../src/lib/stripe", () => ({
  stripeClient: vi.fn(() => ({ checkout: { sessions: { expire } } })),
}));

import { POST } from "../../src/pages/api/publish/cancel";

function makeCtx(body: unknown) {
  const request = new Request("https://stallco.de/api/publish/cancel", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { request, locals: { runtime: { env, ctx: createExecutionContext() } } } as any;
}

async function seedResv(slug: string, token: string, sessionId: string) {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
  ).bind(slug, token, sessionId, now + 31 * 60 * 1000, now).run();
}

describe("POST /api/publish/cancel", () => {
  beforeEach(async () => {
    expire.mockClear();
    await env.DB.exec("DELETE FROM slug_reservations");
  });

  it("expires the session and deletes the reservation for the given token", async () => {
    await seedResv("jordan", "tok-jordan", "cs_jordan");
    const res = await POST(makeCtx({ ht: "tok-jordan" }));
    expect(res.status).toBe(200);
    expect(expire).toHaveBeenCalledWith("cs_jordan");
    const row = await env.DB.prepare("SELECT * FROM slug_reservations WHERE slug=?").bind("jordan").first();
    expect(row).toBeNull();
  });

  it("cannot free another buyer's slug — unknown token is a no-op", async () => {
    await seedResv("jordan", "tok-jordan", "cs_jordan");
    const res = await POST(makeCtx({ ht: "not-the-real-token" }));
    expect(res.status).toBe(200);
    expect(expire).not.toHaveBeenCalled();
    const row = await env.DB.prepare("SELECT * FROM slug_reservations WHERE slug=?").bind("jordan").first();
    expect(row).not.toBeNull(); // other buyer's reservation untouched
  });

  it("400 when the token is missing", async () => {
    const res = await POST(makeCtx({}));
    expect(res.status).toBe(400);
  });
});
