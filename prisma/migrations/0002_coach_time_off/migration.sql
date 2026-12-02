-- Time off blocks (US-SLOT-01, BR-17). Additive to the reference DDL: the spec has no table for blocked ranges.
CREATE TABLE coach_time_off (
  id          uuid PRIMARY KEY,
  coach_id    uuid NOT NULL REFERENCES coaches(id),
  venue_id    uuid REFERENCES venues(id),          -- null = all venues
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  reason      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX coach_time_off_coach_time ON coach_time_off(coach_id, starts_at);
