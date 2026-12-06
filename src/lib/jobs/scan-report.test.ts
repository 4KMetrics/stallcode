import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

const sent: { to: string; slug: string; count: number }[] = [];
vi.mock("../email", () => ({
  sendScanReportEmail: vi.fn(async (_e, to, slug, count) => { sent.push({ to, slug, count }); }),
}));

import { runScanReport } from "./scan-report";

const DAY = 24 * 60 * 60 * 1000;

async function seedPage(id: string, slug: string, status = "active") {
  const now = Date.now();
  await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
  await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
    .bind(id, "u1", slug, status, now + 1e10, now, now).run();
}
async function scanAt(pageId: string, at: number) {
  await env.DB.prepare("INSERT INTO scan_events (id,page_id,scanned_at) VALUES (?,?,?)")
    .bind(crypto.randomUUID(), pageId, at).run();
}

describe("runScanReport", () => {
  beforeEach(async () => {
    sent.length = 0;
    for (const t of ["reminder_log", "scan_events", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("emails a page its trailing-30-day scan count, and doesn't resend the same month", async () => {
    const now = Date.now();
    await seedPage("p1", "jordan");
    await scanAt("p1", now - 2 * DAY);
    await scanAt("p1", now - 10 * DAY);
    await scanAt("p1", now - 40 * DAY); // outside the 30-day window — must NOT count

    await runScanReport(env, now);
    expect(sent).toEqual([{ to: "j@x.co", slug: "jordan", count: 2 }]);

    await runScanReport(env, now); // same month
    expect(sent.length).toBe(1); // no resend
  });

  it("skips a page with zero scans in the window (no '0 scans' email)", async () => {
    const now = Date.now();
    await seedPage("p2", "sam");
    await scanAt("p2", now - 40 * DAY); // only an old scan
    await runScanReport(env, now);
    expect(sent.length).toBe(0);
    const logged = await env.DB.prepare("SELECT COUNT(*) AS c FROM reminder_log WHERE page_id='p2'").first<{ c: number }>();
    expect(logged?.c).toBe(0); // nothing logged, so a future month with real scans still sends
  });

  it("does not email non-active (lapsed/archived) pages", async () => {
    const now = Date.now();
    await seedPage("p3", "late", "read_only");
    await scanAt("p3", now - 1 * DAY);
    await runScanReport(env, now);
    expect(sent.length).toBe(0);
  });
});
