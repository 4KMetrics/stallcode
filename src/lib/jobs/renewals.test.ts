import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";
const sent: any[] = [];
vi.mock("../email", () => ({ sendRenewalEmail: vi.fn(async (_e, to, slug, msg, _url, renewable) => { sent.push({ to, slug, msg, renewable }); }) }));
import { runRenewals, REMINDER_STAGES } from "./renewals";
import { applyInvoicePaid } from "../provision";
const DAY = 24 * 60 * 60 * 1000;
async function seed(id: string, slug: string, expiresAt: number, status = "active") {
  const now = Date.now();
  await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1","j@x.co",now).run();
  await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
    .bind(id,"u1",slug,status,expiresAt,now,now).run();
}
describe("runRenewals", () => {
  beforeEach(async () => { sent.length = 0; for (const t of ["reminder_log","booth_pages","users"]) await env.DB.exec(`DELETE FROM ${t}`); });
  it("sends nothing before expiry — subscriptions auto-renew, no pre-reminders", async () => {
    await seed("p1","jordan", Date.now() + 4 * DAY);
    await runRenewals(env, Date.now());
    expect(sent.length).toBe(0);
  });
  it("sends lapsed for a page past expiry; a second run does not resend", async () => {
    await seed("p2","sam", Date.now() - 1 * DAY);
    await runRenewals(env, Date.now());
    expect(sent.length).toBe(1);
    expect(sent[0].msg).toContain("lapsed");
    await runRenewals(env, Date.now());
    expect(sent.length).toBe(1); // no resend on second run
  });
  it("exposes ordered stages (lapsed/grace only)", () => {
    expect(REMINDER_STAGES.map((s) => s.id)).toEqual(["lapsed","grace60","grace150"]);
  });
  it("re-notifies on a SECOND lapse: reactivation clears the lapse reminder slate", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)"
    ).bind("pr", "u1", "relapse", "read_only", now - DAY, "sub_rl", now, now).run();

    // First lapse: the "has lapsed" notice fires once.
    await runRenewals(env, now);
    expect(sent.length).toBe(1);
    expect(sent[0].msg).toContain("lapsed");

    // Card recovers inside dunning → applyInvoicePaid reactivates and clears the slate.
    await applyInvoicePaid(env, "sub_rl", now + 31 * DAY);
    const cleared = await env.DB.prepare("SELECT COUNT(*) n FROM reminder_log WHERE page_id='pr'").first<{ n: number }>();
    expect(cleared?.n).toBe(0);

    // Second lapse (card fails again): the notice must fire AGAIN, not be swallowed
    // by a once-ever (page_id,'lapsed') row.
    await env.DB.prepare("UPDATE booth_pages SET status='read_only', expires_at=? WHERE id='pr'").bind(now - DAY).run();
    await runRenewals(env, now);
    expect(sent.length).toBe(2);
    expect(sent[1].msg).toContain("lapsed");
  });

  it("self-canceled page gets one honest read-only notice, not the win-back grace nags", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
    // 200 days past expiry: without the self-cancel guard, lapsed+grace60+grace150 are all due.
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,cancel_reason,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)"
    ).bind("pc", "u1", "quit", "read_only", now - 200 * DAY, "user", now, now).run();

    await runRenewals(env, now);

    // Exactly one email, no "renew to bring it back" / "last chance to renew" pitch.
    expect(sent.length).toBe(1);
    expect(sent[0].msg).toContain("canceled");
    expect(sent[0].msg).not.toContain("renew");
    expect(sent[0].renewable).toBe(false);
    const stages = await env.DB.prepare("SELECT stage FROM reminder_log WHERE page_id='pc'").all<{ stage: string }>();
    expect(stages.results.map((r) => r.stage)).toEqual(["lapsed"]);
  });

  it("a successful renewal clears a scheduled-cancel marker (re-activation drops the dashboard notice)", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,stripe_subscription_id,cancel_reason,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind("pcc", "u1", "recer", "active", now + 10 * DAY, "sub_cc", "user", now, now).run();

    await applyInvoicePaid(env, "sub_cc", now + 40 * DAY);

    const row = await env.DB.prepare("SELECT cancel_reason FROM booth_pages WHERE id='pcc'").first<{ cancel_reason: string | null }>();
    expect(row?.cancel_reason).toBeNull();
  });

  it("back-fills earlier unsent stages when first observed past a later threshold (no lost warnings)", async () => {
    // a page already 70 days past expiry, never reminded: lapsed + grace60 are due
    await seed("p3","late", Date.now() - 70 * DAY);
    await runRenewals(env, Date.now());
    const stages = await env.DB.prepare("SELECT stage FROM reminder_log WHERE page_id='p3' ORDER BY stage").all<{ stage: string }>();
    const got = stages.results.map((r) => r.stage).sort();
    expect(got).toEqual(["grace60","lapsed"].sort());
    expect(sent.length).toBe(2); // both due stages sent in one catch-up run
  });

  it("grace60 copy is truthful — the page is read-only, not 'offline'", async () => {
    await seed("pg","late", Date.now() - 70 * DAY);
    await runRenewals(env, Date.now());
    const grace = sent.find((s) => s.msg.includes("read-only") && s.slug === "late");
    expect(grace).toBeTruthy();
    expect(sent.some((s) => s.msg.includes("offline"))).toBe(false);
  });

  it("opted-out user gets only the lapsed status notice, not the grace60/grace150 win-back nags", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,email_opt_out,created_at) VALUES (?,?,?,?)").bind("uo", "opt@x.co", 1, now).run();
    // 200 days past expiry: lapsed + grace60 + grace150 would all be due for a subscribed user.
    await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind("po", "uo", "opted", "read_only", now - 200 * DAY, now, now).run();
    await runRenewals(env, now);
    expect(sent.length).toBe(1);
    expect(sent[0].msg).toContain("lapsed");
    const stages = await env.DB.prepare("SELECT stage FROM reminder_log WHERE page_id='po'").all<{ stage: string }>();
    expect(stages.results.map((r) => r.stage)).toEqual(["lapsed"]);
  });

  it("awaiting_handoff page (paid, never handed off) gets no reminders and is never touched", async () => {
    await seed("pa","stuck", Date.now() - 200 * DAY, "awaiting_handoff");
    await runRenewals(env, Date.now());
    expect(sent.length).toBe(0);
    const stages = await env.DB.prepare("SELECT COUNT(*) n FROM reminder_log WHERE page_id='pa'").first<{ n: number }>();
    expect(stages?.n).toBe(0);
  });
});
