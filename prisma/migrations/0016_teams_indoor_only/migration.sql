-- CC-31..: volleyball is indoor only (D-176): the variant column from 0015 was never exposed, drop it.
ALTER TABLE matches DROP COLUMN vb_variant;

-- VB-BE-06 / V2b: saved teams (reusable rosters)
CREATE TABLE teams (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  sport_code text NOT NULL REFERENCES sports(code),
  city_id uuid REFERENCES cities(id),
  owner_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX teams_owner_idx ON teams(owner_user_id) WHERE deleted_at IS NULL;
CREATE INDEX teams_sport_idx ON teams(sport_code) WHERE deleted_at IS NULL;
CREATE TABLE team_members (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  player_id uuid REFERENCES players(id),
  is_guest boolean NOT NULL DEFAULT false,
  guest_name text,
  role text NOT NULL DEFAULT 'STARTER' CHECK (role IN ('STARTER','BENCH','LIBERO')),
  jersey_no smallint CHECK (jersey_no BETWEEN 0 AND 99),
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((is_guest AND guest_name IS NOT NULL AND player_id IS NULL) OR (NOT is_guest AND player_id IS NOT NULL))
);
CREATE UNIQUE INDEX team_members_player_uq ON team_members(team_id, player_id) WHERE player_id IS NOT NULL;
CREATE INDEX team_members_team_idx ON team_members(team_id, sort_order);

ALTER TABLE match_sides ADD COLUMN team_id uuid REFERENCES teams(id);
ALTER TABLE competition_entries ADD COLUMN team_id uuid REFERENCES teams(id);
