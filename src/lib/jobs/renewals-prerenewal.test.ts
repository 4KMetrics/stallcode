import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// 5e: a yearly subscriber gets exactly one pre-renewal heads-up in the 7-day window
// before the auto-charge; the reminder_log claim makes a second run a no-op.
const pre: { to: string; slug: string; amount: number; unsub: string }[] = [];
vi.mock("../email", () => ({
  sendPreRenewalEmail: vi.fn(async (_e, to, slug, amount, _manage, unsub) => { pre.push({ to, slug, amount, unsub }); }),
  sendRenewalEmail: vi.fn(async () => {}),
}));

import { runRenewals } from "./renewals";
import { RENEW_GRACE_MS } from "../provision";

const DAY = 24 * 60 * 60 * 1000;

describe("runRenewals pre-renewal notice", () => {
  beforeEach(async () => {
    pre.length = 0;
    for (const t of ["reminder_log", "purchases", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("sends one pre-renewal email for a yearly page inside the window; a second run sends none", async () => {
    const now = Date.now();
    // charge lands at expires_at - grace = now + 3 days → inside the 7-day lead window.
    const expiresAt = now + RENEW_GRACE_MS + 3 * DAY;
    await env.DB.prepare("INSERT INTO users (id,email,email_opt_out,created_at) VALUES (?,?,?,?)").bind("u1", "j@x.co", 0, now).run();
    await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind("p1", "u1", "jordan", "active", expiresAt, now, now).run();
    await env.DB.prepare("INSERT INTO purchases (id,user_id,page_id,sku,amount_cents,stripe_session_id,purchased_at) VALUES (?,?,?,?,?,?,?)")
      .bind("pur1", "u1", "p1", "base", 5000, "cs_base_1", now).run();

    await runRenewals(env, now);
    expect(pre).toHaveLength(1);
    expect(pre[0]).toMatchObject({ to: "j@x.co", slug: "jordan", amount: 5000 });
    expect(pre[0].unsub).toContain("/api/unsubscribe?u=u1&sig=");

    await runRenewals(env, now);
    expect(pre).toHaveLength(1); // reminder_log claim prevents a resend
  });

  it("still sends the pre-renewal charge warning to an OPTED-OUT user (account-status, exempt from the marketing opt-out)", async () => {
    const now = Date.now();
    const expiresAt = now + RENEW_GRACE_MS + 3 * DAY;
    // email_opt_out=1: the marketing opt-out must NOT silence the ~$50 charge warning
    // — a silent charge a year later reads as fraud (the dispute this notice prevents).
    await env.DB.prepare("INSERT INTO users (id,email,email_opt_out,created_at) VALUES (?,?,?,?)").bind("u1", "j@x.co", 1, now).run();
    await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind("p1", "u1", "jordan", "active", expiresAt, now, now).run();
    await env.DB.prepare("INSERT INTO purchases (id,user_id,page_id,sku,amount_cents,stripe_session_id,purchased_at) VALUES (?,?,?,?,?,?,?)")
      .bind("pur1", "u1", "p1", "base", 5000, "cs_base_1", now).run();

    await runRenewals(env, now);
    expect(pre).toHaveLength(1);
    expect(pre[0]).toMatchObject({ to: "j@x.co", slug: "jordan", amount: 5000 });
  });
});
