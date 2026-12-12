-- Phase 2 (P2-B tournaments, P2-C selector)
ALTER TYPE role_type ADD VALUE IF NOT EXISTS 'SELECTOR';

CREATE TABLE competitions (
  id uuid PRIMARY KEY,
  organiser_user_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL,
  description text,
  sport_code text NOT NULL REFERENCES sports(code),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','ENTRIES_OPEN','ENTRIES_CLOSED','LIVE','COMPLETED','CANCELLED')),
  city_id uuid REFERENCES cities(id),
  venue_name text,
  starts_on date,
  ends_on date,
  fun_commentary boolean NOT NULL DEFAULT false,
  scorer_user_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX competitions_status_idx ON competitions(status, starts_on);

CREATE TABLE competition_categories (
  id uuid PRIMARY KEY,
  competition_id uuid NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('SINGLES','DOUBLES','MIXED_DOUBLES')),
  fixture_type text NOT NULL DEFAULT 'KNOCKOUT' CHECK (fixture_type IN ('KNOCKOUT','ROUND_ROBIN')),
  format text NOT NULL DEFAULT 'BEST_OF_3' CHECK (format IN ('SINGLE_GAME','BEST_OF_3','BEST_OF_5')),
  points_per_game smallint NOT NULL DEFAULT 21 CHECK (points_per_game IN (11,15,21)),
  deuce boolean NOT NULL DEFAULT true,
  max_entries integer,
  fixture_generated boolean NOT NULL DEFAULT false,
  UNIQUE (competition_id, category)
);

CREATE TABLE competition_entries (
  id uuid PRIMARY KEY,
  competition_id uuid NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  category text NOT NULL,
  status text NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('PENDING_PARTNER','PENDING_PARENT','CONFIRMED','WITHDRAWN')),
  seed integer,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX competition_entries_idx ON competition_entries(competition_id, category);

CREATE TABLE competition_entry_players (
  entry_id uuid NOT NULL REFERENCES competition_entries(id) ON DELETE CASCADE,
  slot_no smallint NOT NULL CHECK (slot_no IN (1,2)),
  player_id uuid NOT NULL REFERENCES players(id),
  accepted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (entry_id, slot_no)
);
CREATE INDEX competition_entry_players_player_idx ON competition_entry_players(player_id);

CREATE TABLE fixtures_rounds (
  id uuid PRIMARY KEY,
  competition_id uuid NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  category text NOT NULL,
  round_no smallint NOT NULL,
  name text NOT NULL,
  UNIQUE (competition_id, category, round_no)
);

ALTER TABLE matches
  ADD COLUMN round_id uuid REFERENCES fixtures_rounds(id),
  ADD COLUMN position smallint,
  ADD COLUMN next_match_id uuid REFERENCES matches(id),
  ADD COLUMN next_side_no smallint CHECK (next_side_no IN (1,2)),
  ADD COLUMN entry1_id uuid REFERENCES competition_entries(id),
  ADD COLUMN entry2_id uuid REFERENCES competition_entries(id),
  ADD CONSTRAINT matches_competition_fk FOREIGN KEY (competition_id) REFERENCES competitions(id);
CREATE INDEX matches_competition_idx ON matches(competition_id, round_id, position);

CREATE TABLE selector_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  org_name text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','VERIFIED','REJECTED')),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE shortlists (
  id uuid PRIMARY KEY,
  selector_user_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shortlists_user_idx ON shortlists(selector_user_id);
CREATE TABLE shortlist_players (
  shortlist_id uuid NOT NULL REFERENCES shortlists(id) ON DELETE CASCADE,
  player_id uuid NOT NULL REFERENCES players(id),
  note text,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (shortlist_id, player_id)
);
