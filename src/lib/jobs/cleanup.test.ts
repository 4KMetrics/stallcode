import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";
const sessions: Record<string, { status: string; payment_status?: string }> = {};
vi.mock("../stripe", () => ({ stripeClient: () => ({ checkout: { sessions: { retrieve: async (id: string) => sessions[id] } } }) }));
import { runReservationCleanup } from "./cleanup";
const DAY = 24 * 60 * 60 * 1000;
async function seedResv(slug: string, sessionId: string, expiresAt: number) {
  await env.DB.prepare("INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)")
    .bind(slug, `tok-${slug}`, sessionId, expiresAt, Date.now()).run();
}
describe("runReservationCleanup", () => {
  beforeEach(async () => { for (const k of Object.keys(sessions)) delete sessions[k]; await env.DB.exec("DELETE FROM slug_reservations"); });
  it("deletes an expired-by-time reservation whose Stripe session is expired", async () => {
    sessions["cs_1"] = { status: "expired" };
    await seedResv("a", "cs_1", Date.now() - DAY);
    await runReservationCleanup(env, Date.now());
    expect(await env.DB.prepare("SELECT 1 FROM slug_reservations WHERE slug='a'").first()).toBeNull();
  });
  it("KEEPS an expired-by-time reservation whose Stripe session is complete+paid (webhook delayed)", async () => {
    sessions["cs_2"] = { status: "complete", payment_status: "paid" };
    await seedResv("b", "cs_2", Date.now() - DAY);
    await runReservationCleanup(env, Date.now());
    expect(await env.DB.prepare("SELECT 1 FROM slug_reservations WHERE slug='b'").first()).not.toBeNull();
  });
  it("sweeps expired rate-limit counters and keeps live ones", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT INTO rate_limits (key,count,expires_at) VALUES ('old',3,?),('live',3,?)").bind(now - 1, now + DAY).run();
    await runReservationCleanup(env, now);
    const keys = await env.DB.prepare("SELECT key FROM rate_limits WHERE key IN ('old','live')").all<{ key: string }>();
    expect(keys.results.map((r) => r.key)).toEqual(["live"]);
  });
  it("still releases dead reservations when the rate-limit sweep fails", async () => {
    sessions["cs_4"] = { status: "expired" };
    await seedResv("d", "cs_4", Date.now() - DAY);
    const sweepFails = {
      ...env,
      DB: {
        prepare: (sql: string) => sql.includes("rate_limits")
          ? { bind: () => ({ run: () => Promise.reject(new Error("D1 down")) }) }
          : env.DB.prepare(sql),
      },
    } as unknown as Env;
    await runReservationCleanup(sweepFails, Date.now());
    expect(await env.DB.prepare("SELECT 1 FROM slug_reservations WHERE slug='d'").first()).toBeNull();
  });
  it("ignores reservations not yet time-expired", async () => {
    sessions["cs_3"] = { status: "open" };
    await seedResv("c", "cs_3", Date.now() + DAY);
    await runReservationCleanup(env, Date.now());
    expect(await env.DB.prepare("SELECT 1 FROM slug_reservations WHERE slug='c'").first()).not.toBeNull();
  });
});
