import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { runScanAggregation } from "./aggregate";
const DAY = 24 * 60 * 60 * 1000;
describe("runScanAggregation", () => {
  beforeEach(async () => {
    for (const t of ["scan_events", "scan_aggregates", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1","j@x.co",now).run();
    await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind("p1","u1","jordan","active",now+1e10,now,now).run();
  });
  it("aggregates yesterday's scans into a daily row and purges >90d raw", async () => {
    const now = Date.now(); const yesterday = now - DAY;
    for (let i = 0; i < 3; i++) await env.DB.prepare("INSERT INTO scan_events (id,page_id,ua_class,scanned_at) VALUES (?,?,?,?)").bind(crypto.randomUUID(),"p1","ios",yesterday).run();
    await env.DB.prepare("INSERT INTO scan_events (id,page_id,ua_class,scanned_at) VALUES (?,?,?,?)").bind("old","p1","ios",now-100*DAY).run();
    await runScanAggregation(env, now);
    const day = new Date(yesterday).toISOString().slice(0,10);
    const agg = await env.DB.prepare("SELECT total_scans FROM scan_aggregates WHERE page_id='p1' AND day=?").bind(day).first<{ total_scans: number }>();
    expect(agg?.total_scans).toBe(3);
    expect(await env.DB.prepare("SELECT 1 FROM scan_events WHERE id='old'").first()).toBeNull();
  });
  it("purges on whole-day boundaries: the retention-edge day keeps ALL its scans across runs", async () => {
    // now at noon so the raw (now - 90d) cutoff would land mid-day. Events on that
    // boundary day straddling noon must survive intact, and the day's aggregate must
    // not shrink on a second run (the old mid-day DELETE half-purged it, then GROUP BY
    // recomputed the day from survivors only).
    const dayStart = Math.floor(Date.now() / DAY) * DAY;
    const now = dayStart + 12 * 60 * 60 * 1000; // noon today
    const edgeDay = Math.floor((now - 90 * DAY) / DAY) * DAY; // UTC-midnight of the retention edge
    const early = edgeDay + 1 * 60 * 60 * 1000;   // 01:00 — before the raw mid-day cutoff
    const late = edgeDay + 20 * 60 * 60 * 1000;    // 20:00 — after it
    for (const t of [early, late]) await env.DB.prepare("INSERT INTO scan_events (id,page_id,ua_class,scanned_at) VALUES (?,?,?,?)").bind(crypto.randomUUID(),"p1","ios",t).run();
    const day = new Date(edgeDay).toISOString().slice(0,10);
    await runScanAggregation(env, now);
    await runScanAggregation(env, now); // second run must NOT shrink the completed day
    const agg = await env.DB.prepare("SELECT total_scans FROM scan_aggregates WHERE page_id='p1' AND day=?").bind(day).first<{ total_scans: number }>();
    expect(agg?.total_scans).toBe(2);
    expect((await env.DB.prepare("SELECT COUNT(*) c FROM scan_events WHERE page_id='p1' AND scanned_at>=?").bind(edgeDay).first<{ c: number }>())?.c).toBe(2);
  });
  it("is idempotent — re-running yields the same totals", async () => {
    const yesterday = Date.now() - DAY;
    await env.DB.prepare("INSERT INTO scan_events (id,page_id,ua_class,scanned_at) VALUES (?,?,?,?)").bind(crypto.randomUUID(),"p1","ios",yesterday).run();
    await runScanAggregation(env, Date.now()); await runScanAggregation(env, Date.now());
    const day = new Date(yesterday).toISOString().slice(0,10);
    const agg = await env.DB.prepare("SELECT total_scans FROM scan_aggregates WHERE page_id='p1' AND day=?").bind(day).first<{ total_scans: number }>();
    expect(agg?.total_scans).toBe(1);
  });
  // Mirrors the dashboard totalScans formula in src/pages/app/index.astro.
  const dashboardTotal = async (now: number): Promise<number> => {
    const todayStart = Math.floor(now / DAY) * DAY;
    const agg = await env.DB.prepare("SELECT COALESCE(SUM(total_scans),0) AS t FROM scan_aggregates WHERE page_id='p1'").first<{ t: number }>();
    const raw = await env.DB.prepare("SELECT COUNT(*) AS c FROM scan_events WHERE page_id='p1' AND scanned_at >= ?").bind(todayStart).first<{ c: number }>();
    return (agg?.t ?? 0) + (raw?.c ?? 0);
  };
  it("dashboard total is identical before and after aggregation (no double-count of retained raw rows)", async () => {
    const now = Date.now();
    const todayStart = Math.floor(now / DAY) * DAY;
    const yesterday = todayStart - 1000; // a completed day
    // Overlap scenario: yesterday already has an aggregate row AND its raw rows still
    // linger (retention < 90d) — the exact state that used to be counted twice.
    await env.DB.prepare("INSERT INTO scan_aggregates (page_id,day,total_scans,link_clicks) VALUES ('p1',?,?, '{}')")
      .bind(new Date(yesterday).toISOString().slice(0,10), 3).run();
    for (let i = 0; i < 3; i++) await env.DB.prepare("INSERT INTO scan_events (id,page_id,ua_class,scanned_at) VALUES (?,?,?,?)").bind(crypto.randomUUID(),"p1","ios",yesterday).run();
    for (let i = 0; i < 2; i++) await env.DB.prepare("INSERT INTO scan_events (id,page_id,ua_class,scanned_at) VALUES (?,?,?,?)").bind(crypto.randomUUID(),"p1","ios",todayStart+1000).run();
    const trueTotal = 3 + 2; // 3 yesterday + 2 today, each scan counted exactly once

    const before = await dashboardTotal(now);
    await runScanAggregation(env, now);
    const after1 = await dashboardTotal(now);
    await runScanAggregation(env, now);
    const after2 = await dashboardTotal(now);

    expect(before).toBe(trueTotal);   // today's raw rows excluded from agg; yesterday's raw excluded from raw term
    expect(after1).toBe(trueTotal);   // aggregation of the completed day does not inflate the total
    expect(after2).toBe(after1);      // stable across a second run — no jump, no daily shrink
  });
});
