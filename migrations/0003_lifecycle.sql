CREATE TABLE scan_events (
  id          TEXT PRIMARY KEY,
  page_id     TEXT NOT NULL REFERENCES booth_pages(id),
  link_id     TEXT,
  ua_class    TEXT NOT NULL DEFAULT 'unknown',
  country     TEXT,
  scanned_at  INTEGER NOT NULL
);
CREATE INDEX idx_scan_events_page_time ON scan_events(page_id, scanned_at);
CREATE INDEX idx_scan_events_time ON scan_events(scanned_at);

CREATE TABLE scan_aggregates (
  page_id      TEXT NOT NULL REFERENCES booth_pages(id),
  day          TEXT NOT NULL,
  total_scans  INTEGER NOT NULL,
  link_clicks  TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (page_id, day)
);
CREATE INDEX idx_scan_aggregates_day ON scan_aggregates(day);

CREATE TABLE reminder_log (
  page_id    TEXT NOT NULL REFERENCES booth_pages(id),
  stage      TEXT NOT NULL,
  sent_at    INTEGER NOT NULL,
  PRIMARY KEY (page_id, stage)
);
