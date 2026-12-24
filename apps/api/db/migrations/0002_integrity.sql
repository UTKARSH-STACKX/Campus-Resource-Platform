-- 0002_integrity.sql : triggers that keep claims and lifecycle consistent in the database itself.

-- ------------------------------------------------------------------
-- Booking lifecycle: legal transitions only (Addendum, Section 4)
-- ------------------------------------------------------------------
CREATE TABLE booking_transitions (
  from_status booking_status NOT NULL,
  to_status   booking_status NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO booking_transitions VALUES
  ('PENDING_CONFIRMATION','CONFIRMED'),
  ('PENDING_CONFIRMATION','CANCELLED'),
  ('PENDING_CONFIRMATION','EXPIRED'),
  ('PENDING_APPROVAL','CONFIRMED'),
  ('PENDING_APPROVAL','REJECTED'),
  ('PENDING_APPROVAL','CANCELLED'),
  ('PENDING_APPROVAL','EXPIRED'),
  ('CONFIRMED','CHECKED_IN'),
  ('CONFIRMED','CANCELLED'),
  ('CONFIRMED','NO_SHOW'),
  ('CHECKED_IN','COMPLETED'),
  ('CHECKED_IN','CANCELLED');

CREATE FUNCTION enforce_booking_insert_status() RETURNS trigger AS $$
BEGIN
  IF NEW.status NOT IN ('PENDING_CONFIRMATION','PENDING_APPROVAL') THEN
    RAISE EXCEPTION 'a booking must start as a pending hold, not %', NEW.status
      USING ERRCODE = 'BK001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER trg_booking_insert_status BEFORE INSERT ON bookings
FOR EACH ROW EXECUTE FUNCTION enforce_booking_insert_status();

CREATE FUNCTION enforce_booking_transition() RETURNS trigger AS $$
BEGIN
  IF NEW.status <> OLD.status AND NOT EXISTS (
       SELECT 1 FROM booking_transitions
       WHERE from_status = OLD.status AND to_status = NEW.status) THEN
    RAISE EXCEPTION 'illegal booking transition % -> %', OLD.status, NEW.status
      USING ERRCODE = 'BK001';
  END IF;
  IF NEW.booking_mode <> OLD.booking_mode OR NEW.resource_id <> OLD.resource_id THEN
    RAISE EXCEPTION 'booking_mode and resource_id are immutable' USING ERRCODE = 'BK001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER trg_booking_transition BEFORE UPDATE ON bookings
FOR EACH ROW EXECUTE FUNCTION enforce_booking_transition();

-- ------------------------------------------------------------------
-- Claims are derived from booking status, so no code path can forget to release one.
-- ------------------------------------------------------------------
CREATE FUNCTION sync_booking_claim() RETURNS trigger AS $$
BEGIN
  IF NEW.booking_mode = 'EXCLUSIVE' AND NEW.status IN
     ('PENDING_APPROVAL','PENDING_CONFIRMATION','CONFIRMED','CHECKED_IN') THEN
    -- NOTE: no ON CONFLICT here. Speculative insertion on a table that also has an exclusion
    -- constraint can make concurrent inserters wait on each other indefinitely.
    IF TG_OP = 'UPDATE' THEN
      UPDATE resource_claims SET during = NEW.during WHERE booking_id = NEW.id;
      IF FOUND THEN RETURN NULL; END IF;
    END IF;
    INSERT INTO resource_claims (resource_id, during, booking_id)
    VALUES (NEW.resource_id, NEW.during, NEW.id);
  ELSE
    DELETE FROM resource_claims WHERE booking_id = NEW.id;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER trg_booking_claim
AFTER INSERT OR UPDATE OF status, starts_at, ends_at ON bookings
FOR EACH ROW EXECUTE FUNCTION sync_booking_claim();

CREATE FUNCTION sync_block_claim() RETURNS trigger AS $$
BEGIN
  IF (SELECT booking_mode FROM resources WHERE id = NEW.resource_id) = 'EXCLUSIVE' THEN
    INSERT INTO resource_claims (resource_id, during, block_id)
    VALUES (NEW.resource_id, tstzrange(NEW.starts_at, NEW.ends_at, '[)'), NEW.id);
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER trg_block_claim AFTER INSERT ON resource_blocks
FOR EACH ROW EXECUTE FUNCTION sync_block_claim();

-- Blocks are immutable: delete and recreate instead of updating.
CREATE FUNCTION forbid_block_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'resource blocks are immutable; delete and recreate' USING ERRCODE = 'BK001';
END $$ LANGUAGE plpgsql;

CREATE TRIGGER trg_block_immutable BEFORE UPDATE OF resource_id, starts_at, ends_at
ON resource_blocks FOR EACH ROW EXECUTE FUNCTION forbid_block_update();
