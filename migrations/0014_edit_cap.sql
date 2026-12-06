-- Fair-use edit cap: 30 link-saves per page per calendar month. Invisible to a
-- real vendor (who edits a handful of times) but blocks a link-farm scripting
-- thousands of URL swaps off one paid page. edit_month is the UTC 'YYYY-MM' the
-- counter belongs to; when the save path sees a stale month it resets to 0, so
-- the cap is per-calendar-month, not a rolling window. NULL edit_month = never
-- edited (defaults to a reset on the first save).
ALTER TABLE booth_pages ADD COLUMN edit_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE booth_pages ADD COLUMN edit_month TEXT;
