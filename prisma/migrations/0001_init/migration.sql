-- KhelVeer Phase 1 · PostgreSQL 16 schema (reference DDL)
-- Source of truth for table/column names. The backend may express this via an ORM (e.g. Prisma),
-- but names, types, enums and constraints must match. Money = integer paise. Timestamps = timestamptz (UTC).
-- IDs = uuid (generate UUIDv7 in the application layer).

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
-- Geo: PostGIS recommended in production. This file uses plain lat/lng + a btree index so it runs anywhere;
-- if PostGIS is available, add: geography(Point,4326) columns on venues.

------------------------------------------------------------
-- Enums
------------------------------------------------------------
CREATE TYPE role_type        AS ENUM ('STUDENT','PARENT','COACH','ACADEMY_ADMIN','PLATFORM_ADMIN');
CREATE TYPE gender_type      AS ENUM ('MALE','FEMALE','OTHER','UNDISCLOSED');
CREATE TYPE batch_gender     AS ENUM ('OPEN','GIRLS','BOYS','WOMEN','MEN');
CREATE TYPE level_type       AS ENUM ('BEGINNER','INTERMEDIATE','ADVANCED','ELITE');
CREATE TYPE fee_type         AS ENUM ('MONTHLY','PER_SESSION','PACKAGE');
CREATE TYPE verification_status AS ENUM ('DRAFT','SUBMITTED','VERIFIED','REJECTED','SUSPENDED');
CREATE TYPE kyc_status       AS ENUM ('NOT_STARTED','PENDING','PASSED','FAILED');
CREATE TYPE credential_type  AS ENUM ('NIS','SAI','FEDERATION_LICENCE','PLAYING_CERTIFICATE','FIRST_AID','POLICE_VERIFICATION','OTHER');
CREATE TYPE batch_status     AS ENUM ('DRAFT','ACTIVE','PAUSED','CLOSED');
CREATE TYPE session_kind     AS ENUM ('BATCH','ONE_ON_ONE');
CREATE TYPE session_status   AS ENUM ('SCHEDULED','CANCELLED','COMPLETED');
CREATE TYPE slot_status      AS ENUM ('OPEN','HELD','BOOKED','BLOCKED','CANCELLED');
CREATE TYPE booking_type     AS ENUM ('TRIAL','ONE_ON_ONE');
CREATE TYPE booking_status   AS ENUM ('HELD','CONFIRMED','COMPLETED','NO_SHOW','CANCELLED_BY_STUDENT','CANCELLED_BY_COACH','EXPIRED');
CREATE TYPE enrolment_status AS ENUM ('WAITLISTED','OFFERED','PENDING_PAYMENT','ACTIVE','RENEWAL_DUE','LAPSED','CANCELLED','EXPIRED');
CREATE TYPE attendance_status AS ENUM ('PRESENT','ABSENT','EXCUSED');
CREATE TYPE attendance_source AS ENUM ('COACH','QR','ADMIN');
CREATE TYPE payment_status   AS ENUM ('CREATED','AUTHORIZED','CAPTURED','FAILED','REFUNDED','PARTIALLY_REFUNDED');
CREATE TYPE payment_purpose  AS ENUM ('ENROLMENT','TRIAL','ONE_ON_ONE','RENEWAL');
CREATE TYPE refund_status    AS ENUM ('REQUESTED','PENDING_COACH','PENDING_ADMIN','APPROVED','REJECTED','PROCESSED','FAILED');
CREATE TYPE payout_status    AS ENUM ('PENDING','APPROVED','PROCESSING','PAID','FAILED');
CREATE TYPE consent_type     AS ENUM ('DATA_PROCESSING','LEADERBOARD_PUBLIC','MEDIA_PUBLIC');
CREATE TYPE review_status    AS ENUM ('PUBLISHED','FLAGGED','HIDDEN');
CREATE TYPE report_status    AS ENUM ('OPEN','ACTIONED','DISMISSED');
CREATE TYPE leaderboard_type AS ENUM ('COACH','PLAYER','ACADEMY');
CREATE TYPE scope_type       AS ENUM ('CITY','STATE','INDIA');
CREATE TYPE notif_channel    AS ENUM ('PUSH','SMS','WHATSAPP','INBOX');

------------------------------------------------------------
-- Reference data
------------------------------------------------------------
CREATE TABLE cities (
  id           uuid PRIMARY KEY,
  name         text NOT NULL,
  state        text NOT NULL,
  lat          numeric(9,6) NOT NULL,
  lng          numeric(9,6) NOT NULL,
  is_active    boolean NOT NULL DEFAULT true,
  UNIQUE (name, state)
);

CREATE TABLE sports (
  code         text PRIMARY KEY,                -- e.g. 'VOLLEYBALL'
  name         text NOT NULL,
  name_hi      text,
  abbr         varchar(3) NOT NULL,
  color        char(7) NOT NULL,                 -- hex
  sort_order   int NOT NULL,
  enabled      boolean NOT NULL DEFAULT true,
  venue_types  jsonb NOT NULL DEFAULT '[]',      -- [{code,label}]
  attributes   jsonb NOT NULL DEFAULT '[]',      -- [{code,label,type,options[]}]
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sport_skills (
  sport_code   text NOT NULL REFERENCES sports(code),
  code         text NOT NULL,
  label        text NOT NULL,
  label_hi     text,
  sort_order   int NOT NULL,
  optional     boolean NOT NULL DEFAULT false,
  active       boolean NOT NULL DEFAULT true,
  PRIMARY KEY (sport_code, code)
);

CREATE TABLE sport_city_overrides (            -- BR-01 force enable
  sport_code   text NOT NULL REFERENCES sports(code),
  city_id      uuid NOT NULL REFERENCES cities(id),
  force_enabled boolean NOT NULL DEFAULT true,
  PRIMARY KEY (sport_code, city_id)
);

CREATE TABLE app_config (                      -- seed/config.json keys
  key          text PRIMARY KEY,
  value        jsonb NOT NULL,
  updated_by   uuid,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

------------------------------------------------------------
-- Accounts
------------------------------------------------------------
CREATE TABLE users (
  id             uuid PRIMARY KEY,
  phone_e164     varchar(16) NOT NULL UNIQUE,     -- +91XXXXXXXXXX
  name           text,
  email          citext,
  avatar_key     text,                            -- object storage key
  language       varchar(5) NOT NULL DEFAULT 'en',
  city_id        uuid REFERENCES cities(id),
  last_active_role role_type,
  kyc_status     kyc_status NOT NULL DEFAULT 'NOT_STARTED',
  kyc_ref        text,                            -- provider reference only, never Aadhaar number
  whatsapp_opt_in boolean NOT NULL DEFAULT false,
  is_suspended   boolean NOT NULL DEFAULT false,
  deleted_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_roles (
  user_id      uuid NOT NULL REFERENCES users(id),
  role         role_type NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role)
);

CREATE TABLE refresh_tokens (
  id           uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users(id),
  token_hash   text NOT NULL,
  device_id    text,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE devices (                         -- push tokens
  id           uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users(id),
  platform     text NOT NULL CHECK (platform IN ('android','ios','web')),
  push_token   text NOT NULL,
  app_version  text,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, push_token)
);

CREATE TABLE user_sports (                     -- S02 selection
  user_id      uuid NOT NULL REFERENCES users(id),
  sport_code   text NOT NULL REFERENCES sports(code),
  PRIMARY KEY (user_id, sport_code)
);

CREATE TABLE sport_requests (
  id           uuid PRIMARY KEY,
  user_id      uuid REFERENCES users(id),
  sport_code   text REFERENCES sports(code),     -- null if free-text sport
  sport_name   text,
  city_id      uuid REFERENCES cities(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);

------------------------------------------------------------
-- Players (adults and children)
------------------------------------------------------------
CREATE TABLE players (
  id             uuid PRIMARY KEY,
  owner_user_id  uuid NOT NULL REFERENCES users(id),  -- adult themself, or parent for a child
  is_self        boolean NOT NULL,                     -- true = the account holder's own profile
  first_name     text NOT NULL,
  last_name      text NOT NULL,
  dob            date NOT NULL,
  gender         gender_type NOT NULL,
  city_id        uuid REFERENCES cities(id),
  avatar_key     text,
  height_cm      int,
  weight_kg      int,
  deleted_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_self_player_per_user ON players(owner_user_id) WHERE is_self AND deleted_at IS NULL;

CREATE TABLE player_sports (
  player_id    uuid NOT NULL REFERENCES players(id),
  sport_code   text NOT NULL REFERENCES sports(code),
  level        level_type,
  attributes   jsonb NOT NULL DEFAULT '{}',          -- {POSITION:'Setter', ...} per sports.attributes
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (player_id, sport_code)
);

CREATE TABLE consents (                         -- BR-40
  id             uuid PRIMARY KEY,
  player_id      uuid NOT NULL REFERENCES players(id),
  parent_user_id uuid NOT NULL REFERENCES users(id),
  type           consent_type NOT NULL,
  granted        boolean NOT NULL,
  text_version   text NOT NULL,
  method         text NOT NULL,                     -- e.g. 'IN_APP_CHECKBOX_AFTER_KYC'
  ip             inet,
  device_id      text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consents_player_type ON consents(player_id, type, created_at DESC);

------------------------------------------------------------
-- Coaches, academies, venues
------------------------------------------------------------
CREATE TABLE academies (
  id             uuid PRIMARY KEY,
  name           text NOT NULL,
  admin_user_id  uuid NOT NULL REFERENCES users(id),
  city_id        uuid REFERENCES cities(id),
  logo_key       text,
  payout_to_academy boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE coaches (
  id             uuid PRIMARY KEY,
  user_id        uuid NOT NULL UNIQUE REFERENCES users(id),
  display_name   text NOT NULL,
  bio            text,
  languages      text[] NOT NULL DEFAULT '{}',
  photo_key      text,
  police_verified boolean NOT NULL DEFAULT false,
  first_verified_at timestamptz,                    -- for BR-37 commission-free window
  academy_id     uuid REFERENCES academies(id),
  gstin          varchar(15),
  payout_method  text CHECK (payout_method IN ('UPI','BANK')),
  payout_masked  text,                              -- e.g. 'ravi@okhdfc' masked / 'XXXX1234'
  payout_ref     text,                              -- provider fund-account id
  payout_verified boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE coach_sports (
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  sport_code     text NOT NULL REFERENCES sports(code),
  years_coaching int NOT NULL CHECK (years_coaching BETWEEN 0 AND 60),
  playing_level  text,                              -- CLUB/DISTRICT/STATE/NATIONAL/PRO/INTERNATIONAL
  specialisations text[] NOT NULL DEFAULT '{}',
  headline       text,                              -- e.g. 'Setter & serve specialist'
  min_age        int, max_age int,
  status         verification_status NOT NULL DEFAULT 'DRAFT',
  rejection_reason text,
  verified_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (coach_id, sport_code)
);

CREATE TABLE credentials (
  id             uuid PRIMARY KEY,
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  sport_code     text REFERENCES sports(code),     -- null = applies to all sports (e.g. police, first aid)
  type           credential_type NOT NULL,
  issuer         text,
  year           int,
  file_key       text NOT NULL,
  verified       boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE venues (
  id             uuid PRIMARY KEY,
  owner_coach_id uuid REFERENCES coaches(id),
  academy_id     uuid REFERENCES academies(id),
  name           text NOT NULL,
  address        text NOT NULL,
  area           text,                              -- locality shown on cards
  city_id        uuid NOT NULL REFERENCES cities(id),
  pincode        varchar(6),
  lat            numeric(9,6) NOT NULL,
  lng            numeric(9,6) NOT NULL,
  facilities     text[] NOT NULL DEFAULT '{}',
  photo_keys     text[] NOT NULL DEFAULT '{}',
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (owner_coach_id IS NOT NULL OR academy_id IS NOT NULL)
);
CREATE INDEX venues_city_latlng ON venues(city_id, lat, lng);

CREATE TABLE venue_sports (
  venue_id       uuid NOT NULL REFERENCES venues(id),
  sport_code     text NOT NULL REFERENCES sports(code),
  venue_type     text NOT NULL,                     -- one of sports.venue_types[].code
  PRIMARY KEY (venue_id, sport_code)
);

------------------------------------------------------------
-- Batches, sessions, slots
------------------------------------------------------------
CREATE TABLE batches (
  id             uuid PRIMARY KEY,
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  sport_code     text NOT NULL REFERENCES sports(code),
  venue_id       uuid NOT NULL REFERENCES venues(id),
  title          varchar(40) NOT NULL,
  level          level_type NOT NULL,
  min_age        int NOT NULL CHECK (min_age BETWEEN 3 AND 90),
  max_age        int NOT NULL CHECK (max_age BETWEEN 3 AND 99),
  gender         batch_gender NOT NULL DEFAULT 'OPEN',
  capacity       int NOT NULL CHECK (capacity BETWEEN 1 AND 60),
  fee_type       fee_type NOT NULL,
  fee_paise      int NOT NULL CHECK (fee_paise BETWEEN 0 AND 5000000),
  package_sessions int,                             -- PACKAGE only
  package_valid_days int,                           -- PACKAGE only
  quarterly_enabled boolean NOT NULL DEFAULT false,
  quarterly_discount_pct int NOT NULL DEFAULT 0 CHECK (quarterly_discount_pct BETWEEN 0 AND 30),
  trial_allowed  boolean NOT NULL DEFAULT true,
  trial_fee_paise int NOT NULL DEFAULT 0,
  custom_skills  jsonb NOT NULL DEFAULT '[]',       -- BR-13: [{code,label}] max 3
  start_date     date NOT NULL,
  end_date       date,
  status         batch_status NOT NULL DEFAULT 'DRAFT',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (max_age >= min_age),
  CHECK (jsonb_array_length(custom_skills) <= 3)
);
CREATE INDEX batches_search ON batches(sport_code, status);

CREATE TABLE batch_schedule (                    -- weekly pattern
  id             uuid PRIMARY KEY,
  batch_id       uuid NOT NULL REFERENCES batches(id),
  weekday        smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),  -- ISO: 1=Mon
  start_time     time NOT NULL,                     -- IST wall clock
  duration_min   int NOT NULL CHECK (duration_min BETWEEN 30 AND 240)
);

CREATE TABLE sessions (
  id             uuid PRIMARY KEY,
  kind           session_kind NOT NULL,
  batch_id       uuid REFERENCES batches(id),
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  sport_code     text NOT NULL REFERENCES sports(code),
  venue_id       uuid NOT NULL REFERENCES venues(id),
  starts_at      timestamptz NOT NULL,
  ends_at        timestamptz NOT NULL,
  status         session_status NOT NULL DEFAULT 'SCHEDULED',
  cancel_reason  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK ((kind = 'BATCH') = (batch_id IS NOT NULL))
);
CREATE INDEX sessions_coach_time ON sessions(coach_id, starts_at);
CREATE UNIQUE INDEX sessions_batch_start ON sessions(batch_id, starts_at) WHERE batch_id IS NOT NULL;

CREATE TABLE slots (                            -- 1-on-1 availability (BR-18)
  id             uuid PRIMARY KEY,
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  sport_code     text NOT NULL REFERENCES sports(code),
  venue_id       uuid NOT NULL REFERENCES venues(id),
  starts_at      timestamptz NOT NULL,
  duration_min   int NOT NULL CHECK (duration_min IN (30,45,60,90)),
  buffer_min     int NOT NULL DEFAULT 0 CHECK (buffer_min BETWEEN 0 AND 30),
  price_paise    int NOT NULL CHECK (price_paise >= 0),
  status         slot_status NOT NULL DEFAULT 'OPEN',
  repeat_group_id uuid,                             -- slots created by one weekly-repeat request
  block_reason   text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX slots_coach_time ON slots(coach_id, starts_at);

------------------------------------------------------------
-- Bookings & enrolments
------------------------------------------------------------
CREATE TABLE bookings (                         -- trials and 1-on-1
  id             uuid PRIMARY KEY,
  type           booking_type NOT NULL,
  player_id      uuid NOT NULL REFERENCES players(id),
  booked_by_user_id uuid NOT NULL REFERENCES users(id),
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  sport_code     text NOT NULL REFERENCES sports(code),
  session_id     uuid REFERENCES sessions(id),     -- trial on a batch session
  slot_id        uuid REFERENCES slots(id),        -- trial or 1-on-1 on a slot
  price_paise    int NOT NULL DEFAULT 0,
  status         booking_status NOT NULL DEFAULT 'HELD',
  hold_expires_at timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (session_id IS NOT NULL OR slot_id IS NOT NULL)
);
-- BR-32: one trial per player per coach per sport (excluding expired/cancelled)
CREATE UNIQUE INDEX one_trial_per_player_coach_sport ON bookings(player_id, coach_id, sport_code)
  WHERE type = 'TRIAL' AND status IN ('HELD','CONFIRMED','COMPLETED','NO_SHOW');

CREATE TABLE enrolments (
  id             uuid PRIMARY KEY,
  batch_id       uuid NOT NULL REFERENCES batches(id),
  player_id      uuid NOT NULL REFERENCES players(id),
  enrolled_by_user_id uuid NOT NULL REFERENCES users(id),
  status         enrolment_status NOT NULL,
  plan           text NOT NULL CHECK (plan IN ('MONTHLY','QUARTERLY','PER_SESSION','PACKAGE')),
  cycle_start    date,
  cycle_end      date,
  sessions_remaining int,                           -- PACKAGE
  waitlist_position int,
  offer_expires_at timestamptz,
  hold_expires_at timestamptz,
  autopay_mandate_id text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_live_enrolment ON enrolments(batch_id, player_id)
  WHERE status IN ('WAITLISTED','OFFERED','PENDING_PAYMENT','ACTIVE','RENEWAL_DUE');
CREATE INDEX enrolments_batch_status ON enrolments(batch_id, status);

CREATE TABLE session_participants (            -- who is expected at a session (materialised for roster)
  session_id     uuid NOT NULL REFERENCES sessions(id),
  player_id      uuid NOT NULL REFERENCES players(id),
  enrolment_id   uuid REFERENCES enrolments(id),
  booking_id     uuid REFERENCES bookings(id),
  is_trial       boolean NOT NULL DEFAULT false,
  PRIMARY KEY (session_id, player_id)
);

CREATE TABLE attendance (
  session_id     uuid NOT NULL REFERENCES sessions(id),
  player_id      uuid NOT NULL REFERENCES players(id),
  status         attendance_status NOT NULL,
  source         attendance_source NOT NULL,
  marked_by_user_id uuid REFERENCES users(id),
  marked_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, player_id)
);

------------------------------------------------------------
-- Money
------------------------------------------------------------
CREATE TABLE payments (
  id             uuid PRIMARY KEY,
  payer_user_id  uuid NOT NULL REFERENCES users(id),
  purpose        payment_purpose NOT NULL,
  enrolment_id   uuid REFERENCES enrolments(id),
  booking_id     uuid REFERENCES bookings(id),
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  amount_paise   int NOT NULL CHECK (amount_paise > 0),
  commission_paise int NOT NULL DEFAULT 0,
  status         payment_status NOT NULL DEFAULT 'CREATED',
  gateway        text NOT NULL,                     -- e.g. 'razorpay'
  gateway_order_id text UNIQUE,
  gateway_payment_id text UNIQUE,
  method         text,                              -- upi/card/netbanking
  failure_reason text,
  idempotency_key text NOT NULL UNIQUE,
  captured_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (enrolment_id IS NOT NULL OR booking_id IS NOT NULL)
);
CREATE INDEX payments_coach_captured ON payments(coach_id, captured_at);

CREATE TABLE invoices (
  id             uuid PRIMARY KEY,
  payment_id     uuid NOT NULL UNIQUE REFERENCES payments(id),
  number         text NOT NULL UNIQUE,              -- KV/2026-27/000123
  coach_gstin    varchar(15),
  amount_paise   int NOT NULL,
  pdf_key        text,
  issued_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE refunds (
  id             uuid PRIMARY KEY,
  payment_id     uuid NOT NULL REFERENCES payments(id),
  requested_by_user_id uuid REFERENCES users(id),
  computed_paise int NOT NULL,                      -- BR-38 computed
  approved_paise int,
  status         refund_status NOT NULL DEFAULT 'REQUESTED',
  reason         text,
  decision_note  text,
  gateway_refund_id text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payouts (
  id             uuid PRIMARY KEY,
  coach_id       uuid REFERENCES coaches(id),
  academy_id     uuid REFERENCES academies(id),
  period_start   date NOT NULL,
  period_end     date NOT NULL,
  gross_paise    int NOT NULL,
  commission_paise int NOT NULL,
  gst_on_commission_paise int NOT NULL,
  refunds_paise  int NOT NULL,
  net_paise      int NOT NULL,
  status         payout_status NOT NULL DEFAULT 'PENDING',
  gateway_payout_id text,
  statement_key  text,
  scheduled_for  date NOT NULL,
  paid_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (coach_id IS NOT NULL OR academy_id IS NOT NULL)
);

CREATE TABLE payout_items (
  payout_id      uuid NOT NULL REFERENCES payouts(id),
  payment_id     uuid REFERENCES payments(id),
  refund_id      uuid REFERENCES refunds(id),
  amount_paise   int NOT NULL,                      -- negative for refunds
  CHECK (payment_id IS NOT NULL OR refund_id IS NOT NULL)
);

------------------------------------------------------------
-- Skills, ratings, reviews, leaderboards
------------------------------------------------------------
CREATE TABLE assessments (
  id             uuid PRIMARY KEY,
  player_id      uuid NOT NULL REFERENCES players(id),
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  sport_code     text NOT NULL REFERENCES sports(code),
  batch_id       uuid REFERENCES batches(id),
  period_month   date NOT NULL,                     -- first day of month (BR-47)
  note           varchar(300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (player_id, sport_code, coach_id, period_month)
);

CREATE TABLE assessment_scores (
  assessment_id  uuid NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  skill_code     text NOT NULL,                     -- template skill code or custom skill code
  is_custom      boolean NOT NULL DEFAULT false,
  score          smallint NOT NULL CHECK (score BETWEEN 1 AND 10),
  PRIMARY KEY (assessment_id, skill_code)
);

CREATE TABLE player_ratings (                   -- BR-22, latest value per player-sport
  player_id      uuid NOT NULL REFERENCES players(id),
  sport_code     text NOT NULL REFERENCES sports(code),
  rating         int,                               -- null = not yet eligible
  mean_skill     numeric(4,2),
  verified_factor numeric(3,2),
  attendance_factor numeric(3,2),
  computed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (player_id, sport_code)
);

CREATE TABLE coach_scores (                     -- BR-20, latest value per coach-sport
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  sport_code     text NOT NULL REFERENCES sports(code),
  score          int NOT NULL CHECK (score BETWEEN 0 AND 1000),
  r_reviews      numeric(5,4) NOT NULL,
  r_retention    numeric(5,4) NOT NULL,
  r_improvement  numeric(5,4) NOT NULL,
  r_verification numeric(5,4) NOT NULL,
  r_responsiveness numeric(5,4) NOT NULL,
  review_count   int NOT NULL,
  review_avg     numeric(3,2),
  active_students int NOT NULL,
  retention_pct  int,
  computed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (coach_id, sport_code)
);

CREATE TABLE leaderboard_snapshots (            -- BR-23 weekly
  id             uuid PRIMARY KEY,
  type           leaderboard_type NOT NULL,
  sport_code     text NOT NULL REFERENCES sports(code),
  scope          scope_type NOT NULL,
  scope_value    text,                              -- city id / state name / null for India
  segment        text NOT NULL DEFAULT 'ALL',       -- e.g. 'F:U23' for player boards
  taken_at       timestamptz NOT NULL,
  entries        jsonb NOT NULL                     -- [{entityId, rank, score}]
);
CREATE INDEX leaderboard_lookup ON leaderboard_snapshots(type, sport_code, scope, scope_value, segment, taken_at DESC);

CREATE TABLE badges (
  code           text PRIMARY KEY,
  sport_code     text REFERENCES sports(code),
  label          text NOT NULL,
  rule           jsonb NOT NULL
);

CREATE TABLE player_badges (
  player_id      uuid NOT NULL REFERENCES players(id),
  badge_code     text NOT NULL REFERENCES badges(code),
  sport_code     text REFERENCES sports(code),
  awarded_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (player_id, badge_code)
);

CREATE TABLE reviews (
  id             uuid PRIMARY KEY,
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  sport_code     text NOT NULL REFERENCES sports(code),
  player_id      uuid NOT NULL REFERENCES players(id),
  author_user_id uuid NOT NULL REFERENCES users(id),
  enrolment_id   uuid REFERENCES enrolments(id),
  booking_id     uuid REFERENCES bookings(id),
  stars          smallint NOT NULL CHECK (stars BETWEEN 1 AND 5),
  tags           text[] NOT NULL DEFAULT '{}',
  body           varchar(500),
  coach_reply    varchar(300),
  status         review_status NOT NULL DEFAULT 'PUBLISHED',
  editable_until timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (enrolment_id IS NOT NULL OR booking_id IS NOT NULL)
);
CREATE UNIQUE INDEX one_review_per_enrolment ON reviews(enrolment_id) WHERE enrolment_id IS NOT NULL;

CREATE TABLE favourites (
  user_id        uuid NOT NULL REFERENCES users(id),
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  seat_alert_batch_id uuid REFERENCES batches(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, coach_id)
);

------------------------------------------------------------
-- Chat, notifications, moderation, audit
------------------------------------------------------------
CREATE TABLE chat_threads (
  id             uuid PRIMARY KEY,
  coach_id       uuid NOT NULL REFERENCES coaches(id),
  member_user_id uuid NOT NULL REFERENCES users(id),     -- student or parent
  sport_code     text REFERENCES sports(code),
  started_by_user_id uuid NOT NULL REFERENCES users(id),
  first_response_at timestamptz,                         -- for BR-20 RESP
  last_message_at timestamptz,
  blocked_by_user_id uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (coach_id, member_user_id)
);

CREATE TABLE chat_messages (
  id             uuid PRIMARY KEY,
  thread_id      uuid NOT NULL REFERENCES chat_threads(id),
  sender_user_id uuid NOT NULL REFERENCES users(id),
  body           text,
  image_key      text,
  masked         boolean NOT NULL DEFAULT false,         -- BR-50 contact masking applied
  created_at     timestamptz NOT NULL DEFAULT now(),
  read_at        timestamptz,
  CHECK (body IS NOT NULL OR image_key IS NOT NULL)
);
CREATE INDEX chat_messages_thread ON chat_messages(thread_id, created_at);

CREATE TABLE notifications (
  id             uuid PRIMARY KEY,
  user_id        uuid NOT NULL REFERENCES users(id),
  event          text NOT NULL,                          -- e.g. SESSION_CANCELLED
  title          text NOT NULL,
  body           text NOT NULL,
  deep_link      text,                                   -- khelveer://sessions/{id}
  channels       notif_channel[] NOT NULL,
  read_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user ON notifications(user_id, created_at DESC);

CREATE TABLE notification_prefs (
  user_id        uuid NOT NULL REFERENCES users(id),
  category       text NOT NULL,                          -- REMINDERS, PAYMENTS, ATTENDANCE, MARKETING...
  enabled        boolean NOT NULL DEFAULT true,
  PRIMARY KEY (user_id, category)
);

CREATE TABLE reports (
  id             uuid PRIMARY KEY,
  reporter_user_id uuid NOT NULL REFERENCES users(id),
  target_type    text NOT NULL CHECK (target_type IN ('REVIEW','CHAT_THREAD','COACH','USER')),
  target_id      uuid NOT NULL,
  reason         text NOT NULL,
  status         report_status NOT NULL DEFAULT 'OPEN',
  resolution_note text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE uploads (
  key            text PRIMARY KEY,
  owner_user_id  uuid NOT NULL REFERENCES users(id),
  purpose        text NOT NULL,                          -- AVATAR, CREDENTIAL, VENUE_PHOTO, CHAT_IMAGE
  content_type   text NOT NULL,
  size_bytes     int NOT NULL,
  scanned        boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE idempotency_keys (
  key            text PRIMARY KEY,
  user_id        uuid NOT NULL,
  request_hash   text NOT NULL,
  response_status int,
  response_body  jsonb,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  id             bigserial PRIMARY KEY,
  actor_user_id  uuid,
  action         text NOT NULL,                          -- e.g. COACH_VERIFIED, REFUND_APPROVED, CONFIG_UPDATED
  entity_type    text NOT NULL,
  entity_id      text NOT NULL,
  before         jsonb,
  after          jsonb,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE analytics_events (
  id             bigserial PRIMARY KEY,
  user_hash      text,
  name           text NOT NULL,
  props          jsonb NOT NULL DEFAULT '{}',
  occurred_at    timestamptz NOT NULL,
  received_at    timestamptz NOT NULL DEFAULT now()
);
