import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// tq-1: two concurrent runScanReport runs against one seeded page must produce
// exactly ONE email and ONE reminder_log row — the reminder_log INSERT OR IGNORE
// claim is the single-send guard.
const sent: { to: string; slug: string; count: number; unsub: string }[] = [];
vi.mock("../email", () => ({
  sendScanReportEmail: vi.fn(async (_e, to, slug, count, _dash, unsub) => {
    sent.push({ to, slug, count, unsub });
  }),
}));

import { runScanReport } from "./scan-report";

const DAY = 24 * 60 * 60 * 1000;

describe("runScanReport concurrency", () => {
  beforeEach(async () => {
    sent.length = 0;
    for (const t of ["reminder_log", "scan_events", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("fires only one email + one reminder_log row under concurrent runs", async () => {
    const now = Date.now();
    // email_opt_out=0 so the marketing-shaped scan report is eligible.
    await env.DB.prepare("INSERT INTO users (id,email,email_opt_out,created_at) VALUES (?,?,?,?)").bind("u1", "j@x.co", 0, now).run();
    await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind("p1", "u1", "jordan", "active", now + 1e10, now, now).run();
    for (let i = 0; i < 3; i++) {
      await env.DB.prepare("INSERT INTO scan_events (id,page_id,scanned_at) VALUES (?,?,?)")
        .bind(crypto.randomUUID(), "p1", now - i * DAY).run();
    }

    await Promise.all([runScanReport(env, now), runScanReport(env, now)]);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "j@x.co", slug: "jordan", count: 3 });
    expect(sent[0].unsub).toContain("/api/unsubscribe?u=u1&sig=");

    const rows = await env.DB.prepare("SELECT COUNT(*) AS c FROM reminder_log WHERE page_id='p1'").first<{ c: number }>();
    expect(rows?.c).toBe(1);
  });
});
