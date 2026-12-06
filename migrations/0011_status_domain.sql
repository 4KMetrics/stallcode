-- booth_pages.status drives lifecycle, serving, and billing sweeps; an out-of-domain
-- value silently drops a page out of every WHERE status=... query while Stripe keeps
-- billing. SQLite can't ALTER..ADD CHECK, so triggers make bad states unrepresentable.
CREATE TRIGGER trg_booth_pages_status_insert
BEFORE INSERT ON booth_pages
WHEN NEW.status NOT IN ('active','read_only','awaiting_handoff','archived','archived_abusive')
BEGIN
  SELECT RAISE(ABORT, 'invalid booth_pages.status');
END;

CREATE TRIGGER trg_booth_pages_status_update
BEFORE UPDATE OF status ON booth_pages
WHEN NEW.status NOT IN ('active','read_only','awaiting_handoff','archived','archived_abusive')
BEGIN
  SELECT RAISE(ABORT, 'invalid booth_pages.status');
END;
