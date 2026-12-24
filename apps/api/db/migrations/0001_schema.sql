-- 0001_schema.sql : core tables, enums, constraints and indexes
-- Timestamps are timestamptz (UTC). Campus-facing time zone is Asia/Kolkata.

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TYPE account_status AS ENUM
  ('PENDING_EMAIL','PENDING_APPROVAL','ACTIVE','REJECTED','SUSPENDED');
CREATE TYPE user_role AS ENUM ('STUDENT','FACULTY','ADMIN');
CREATE TYPE booking_mode AS ENUM ('EXCLUSIVE','CAPACITY');
CREATE TYPE booking_status AS ENUM
  ('PENDING_APPROVAL','PENDING_CONFIRMATION','CONFIRMED','CHECKED_IN',
   'COMPLETED','CANCELLED','EXPIRED','NO_SHOW','REJECTED');

-- ---------------------------------------------------------------- users
CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email            text NOT NULL,
  email_canonical  text NOT NULL UNIQUE,
  password_hash    text NOT NULL,
  full_name        text NOT NULL CHECK (char_length(full_name) BETWEEN 1 AND 120),
  requested_role   user_role NOT NULL CHECK (requested_role IN ('STUDENT','FACULTY')),
  role             user_role,
  account_status   account_status NOT NULL DEFAULT 'PENDING_EMAIL',
  email_verified_at timestamptz,
  approved_by      uuid REFERENCES users(id),
  approved_at      timestamptz,
  rejection_reason text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (account_status <> 'ACTIVE' OR role IS NOT NULL)
);
CREATE INDEX users_status_idx ON users (account_status, created_at);

CREATE TABLE email_verification_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose     text NOT NULL CHECK (purpose IN ('VERIFY_EMAIL','PASSWORD_RESET')),
  token_hash  text NOT NULL,
  expires_at  timestamptz NOT NULL,
  attempts    int NOT NULL DEFAULT 0,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX evt_user_idx ON email_verification_tokens (user_id, purpose, created_at DESC);
CREATE INDEX evt_expiry_idx ON email_verification_tokens (expires_at);

CREATE TABLE refresh_sessions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id      uuid NOT NULL,
  token_hash     text NOT NULL UNIQUE,
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  used_at        timestamptz,
  replaced_by_id uuid REFERENCES refresh_sessions(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_user_idx ON refresh_sessions (user_id);
CREATE INDEX refresh_family_idx ON refresh_sessions (family_id);

-- ------------------------------------------------------------ resources
CREATE TABLE resources (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                  text NOT NULL UNIQUE CHECK (char_length(name) BETWEEN 1 AND 120),
  type                  text NOT NULL CHECK (type IN
    ('COMPUTER_LAB','CLASSROOM','SEMINAR_HALL','PROJECTOR','GPU_WORKSTATION',
     'SPORTS_FACILITY','STUDY_ROOM','EVENT_EQUIPMENT','OTHER')),
  description           text NOT NULL DEFAULT '',
  building              text NOT NULL DEFAULT '',
  room                  text NOT NULL DEFAULT '',
  capacity              int NOT NULL CHECK (capacity > 0),
  booking_mode          booking_mode NOT NULL,
  slot_minutes          int NOT NULL DEFAULT 30 CHECK (slot_minutes IN (15,30,60,120)),
  status                text NOT NULL DEFAULT 'ACTIVE'
                          CHECK (status IN ('ACTIVE','DISABLED','MAINTENANCE','ARCHIVED')),
  requires_approval     boolean NOT NULL DEFAULT false,
  min_duration_minutes  int NOT NULL DEFAULT 30 CHECK (min_duration_minutes > 0),
  max_duration_minutes  int NOT NULL DEFAULT 240,
  rules_json            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (max_duration_minutes >= min_duration_minutes)
);
CREATE INDEX resources_filter_idx ON resources (status, type);

CREATE TABLE resource_features (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id    uuid NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  feature_name   text NOT NULL,
  feature_value  text NOT NULL DEFAULT ''
);
CREATE INDEX resource_features_idx ON resource_features (resource_id);

CREATE TABLE resource_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id uuid NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  weekday     int NOT NULL CHECK (weekday BETWEEN 0 AND 6),   -- 0 = Sunday (Asia/Kolkata)
  opens_at    time NOT NULL,
  closes_at   time NOT NULL,
  is_closed   boolean NOT NULL DEFAULT false,
  UNIQUE (resource_id, weekday),
  CHECK (is_closed OR opens_at < closes_at)
);

CREATE TABLE resource_blocks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id uuid NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  reason      text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300),
  created_by  uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (starts_at < ends_at)
);
CREATE INDEX resource_blocks_idx ON resource_blocks (resource_id, starts_at, ends_at);

CREATE TABLE resource_managers (
  resource_id uuid NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id),
  granted_by  uuid NOT NULL REFERENCES users(id),
  granted_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (resource_id, user_id)
);

-- -------------------------------------------------------------- bookings
CREATE TABLE bookings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id      uuid NOT NULL REFERENCES resources(id),
  user_id          uuid NOT NULL REFERENCES users(id),
  starts_at        timestamptz NOT NULL,
  ends_at          timestamptz NOT NULL,
  units            int NOT NULL DEFAULT 1 CHECK (units > 0),
  status           booking_status NOT NULL,
  booking_mode     booking_mode NOT NULL,          -- snapshot of resource mode, never updated
  source           text NOT NULL DEFAULT 'DIRECT' CHECK (source IN ('DIRECT','WAITLIST_OFFER','ADMIN')),
  purpose          text NOT NULL DEFAULT '' CHECK (char_length(purpose) <= 500),
  expires_at       timestamptz,
  confirmed_at     timestamptz,
  checked_in_at    timestamptz,
  checked_in_by    uuid REFERENCES users(id),
  no_show_at       timestamptz,
  cancelled_by     uuid REFERENCES users(id),
  cancel_reason    text,
  decided_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  during           tstzrange GENERATED ALWAYS AS (tstzrange(starts_at, ends_at, '[)')) STORED,
  CHECK (starts_at < ends_at),
  CHECK (booking_mode = 'CAPACITY' OR units = 1)
);
CREATE INDEX bookings_user_idx     ON bookings (user_id, created_at DESC);
CREATE INDEX bookings_resource_idx ON bookings (resource_id, starts_at, ends_at);
CREATE INDEX bookings_pending_idx  ON bookings (expires_at)
  WHERE status IN ('PENDING_CONFIRMATION','PENDING_APPROVAL');
CREATE INDEX bookings_confirmed_idx ON bookings (starts_at) WHERE status = 'CONFIRMED';
CREATE INDEX bookings_checkedin_idx ON bookings (ends_at)   WHERE status = 'CHECKED_IN';

-- One table holds every claim on an EXCLUSIVE resource's time: bookings AND blocks.
-- The exclusion constraint is the final authority against double booking.
CREATE TABLE resource_claims (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id uuid NOT NULL REFERENCES resources(id),
  during      tstzrange NOT NULL CHECK (NOT isempty(during)),
  booking_id  uuid UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
  block_id    uuid UNIQUE REFERENCES resource_blocks(id) ON DELETE CASCADE,
  CHECK (num_nonnulls(booking_id, block_id) = 1),
  CONSTRAINT resource_claims_no_overlap
    EXCLUDE USING gist (resource_id WITH =, during WITH &&)
);

-- ------------------------------------------------------ capacity inventory
CREATE TABLE resource_slot_inventory (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id    uuid NOT NULL REFERENCES resources(id),
  starts_at      timestamptz NOT NULL,
  ends_at        timestamptz NOT NULL,
  total_capacity int NOT NULL CHECK (total_capacity > 0),
  reserved_units int NOT NULL DEFAULT 0,
  is_blocked     boolean NOT NULL DEFAULT false,
  UNIQUE (resource_id, starts_at),
  CONSTRAINT reserved_in_range CHECK (reserved_units BETWEEN 0 AND total_capacity),
  CHECK (starts_at < ends_at)
);

CREATE TABLE booking_slot_allocations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id        uuid NOT NULL REFERENCES bookings(id),
  slot_inventory_id uuid NOT NULL REFERENCES resource_slot_inventory(id),
  units             int NOT NULL CHECK (units > 0),
  released_at       timestamptz,
  UNIQUE (booking_id, slot_inventory_id)
);
CREATE INDEX allocations_slot_idx ON booking_slot_allocations (slot_inventory_id)
  WHERE released_at IS NULL;

-- --------------------------------------------------------------- waitlist
-- statuses: WAITING, OFFERED, ACCEPTED, DECLINED, EXPIRED, CANCELLED
-- (promotion logic is implemented in a later phase; the table is created now.)
CREATE TABLE waitlist_entries (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id        uuid NOT NULL REFERENCES resources(id),
  user_id            uuid NOT NULL REFERENCES users(id),
  starts_at          timestamptz NOT NULL,
  ends_at            timestamptz NOT NULL,
  units              int NOT NULL DEFAULT 1 CHECK (units > 0),
  status             text NOT NULL DEFAULT 'WAITING' CHECK (status IN
    ('WAITING','OFFERED','ACCEPTED','DECLINED','EXPIRED','CANCELLED')),
  priority_score     int NOT NULL DEFAULT 0,
  offered_booking_id uuid REFERENCES bookings(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (starts_at < ends_at)
);
CREATE UNIQUE INDEX waitlist_one_active
  ON waitlist_entries (user_id, resource_id, starts_at, ends_at)
  WHERE status IN ('WAITING','OFFERED');
CREATE INDEX waitlist_candidates
  ON waitlist_entries (resource_id, starts_at, ends_at, priority_score DESC, created_at, id)
  WHERE status = 'WAITING';

-- ------------------------------------------------------ supporting tables
CREATE TABLE notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       text NOT NULL,
  title      text NOT NULL,
  body       text NOT NULL DEFAULT '',
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);
CREATE INDEX notifications_unread ON notifications (user_id, created_at DESC) WHERE read_at IS NULL;

CREATE TABLE audit_logs (
  id            bigserial PRIMARY KEY,
  actor_user_id uuid REFERENCES users(id),
  action        text NOT NULL,
  entity_type   text NOT NULL,
  entity_id     text NOT NULL,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_entity_idx ON audit_logs (entity_type, entity_id, created_at DESC);
CREATE INDEX audit_actor_idx  ON audit_logs (actor_user_id, created_at DESC);

CREATE TABLE idempotency_keys (
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key             text NOT NULL CHECK (char_length(key) BETWEEN 8 AND 128),
  request_hash    text NOT NULL,
  response_status int,
  response_json   jsonb,
  expires_at      timestamptz NOT NULL,
  PRIMARY KEY (user_id, key)
);
CREATE INDEX idempotency_expiry_idx ON idempotency_keys (expires_at);

CREATE TABLE booking_attempts (
  id          bigserial PRIMARY KEY,
  user_id     uuid,
  resource_id uuid,
  starts_at   timestamptz,
  ends_at     timestamptz,
  outcome     text NOT NULL CHECK (outcome IN
    ('CREATED','CONFLICT','QUOTA','POLICY','VALIDATION','ERROR')),
  error_code  text,
  request_id  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX booking_attempts_idx ON booking_attempts (resource_id, created_at DESC);

CREATE TABLE role_policies (
  role                text PRIMARY KEY CHECK (role IN ('STUDENT','FACULTY')),
  max_active_bookings int NOT NULL CHECK (max_active_bookings > 0),
  max_pending_holds   int NOT NULL CHECK (max_pending_holds > 0),
  max_booking_minutes int NOT NULL CHECK (max_booking_minutes > 0),
  max_advance_days    int NOT NULL CHECK (max_advance_days > 0)
);
INSERT INTO role_policies VALUES ('STUDENT', 5, 2, 240, 14), ('FACULTY', 10, 3, 480, 30);

CREATE TABLE user_penalties (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id),
  booking_id uuid NOT NULL REFERENCES bookings(id),
  type       text NOT NULL CHECK (type IN ('WARNING','WAITLIST_DEPRIORITIZED')),
  starts_at  timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  waived_by  uuid REFERENCES users(id),
  waived_at  timestamptz,
  reason     text
);
CREATE INDEX penalties_user_idx ON user_penalties (user_id, starts_at DESC);
