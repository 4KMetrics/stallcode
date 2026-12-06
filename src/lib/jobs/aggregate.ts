const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_DAYS = 90;

export async function runScanAggregation(env: Env, now: number): Promise<void> {
  // Roll up only COMPLETED days (< today's UTC midnight). Today's events stay raw so
  // the dashboard can count them without overlapping the aggregate rows written here
  // (see src/pages/app/index.astro totalScans — the two windows must stay disjoint).
  const todayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const rows = await env.DB.prepare(
    `SELECT page_id, strftime('%Y-%m-%d', scanned_at/1000, 'unixepoch') AS day, COUNT(*) AS total
     FROM scan_events WHERE scanned_at < ?1 GROUP BY page_id, day`
  ).bind(todayStart).all<{ page_id: string; day: string; total: number }>();
  for (const r of rows.results) {
    await env.DB.prepare(
      `INSERT INTO scan_aggregates (page_id, day, total_scans, link_clicks) VALUES (?1, ?2, ?3, '{}')
       ON CONFLICT(page_id, day) DO UPDATE SET total_scans = ?3`
    ).bind(r.page_id, r.day, r.total).run();
  }
  // Purge on a whole-day boundary: UTC-midnight of (now - RETENTION_DAYS), not the raw
  // mid-day timestamp. A mid-day cutoff half-purges the boundary day; the next run's
  // GROUP BY then recomputes that day's aggregate from the survivors only and the
  // ON CONFLICT DO UPDATE overwrites the previously-correct total with the partial count.
  const purgeCutoff = Math.floor((now - RETENTION_DAYS * DAY_MS) / DAY_MS) * DAY_MS;
  await env.DB.prepare("DELETE FROM scan_events WHERE scanned_at < ?").bind(purgeCutoff).run();
}
