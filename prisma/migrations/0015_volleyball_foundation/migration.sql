-- CC-31 / VB-BE-01, VB-BE-02 (V-M1): volleyball foundation. Additive; badminton rows and behaviour unchanged.
ALTER TABLE sports ADD COLUMN scoring_enabled boolean NOT NULL DEFAULT false;
UPDATE sports SET scoring_enabled = true WHERE code IN ('BADMINTON','VOLLEYBALL');

-- matches: team category, 25-point sets, volleyball format
ALTER TABLE matches DROP CONSTRAINT IF EXISTS matches_category_check;
ALTER TABLE matches ADD CONSTRAINT matches_category_check CHECK (category IN ('SINGLES','DOUBLES','MIXED_DOUBLES','TEAM'));
ALTER TABLE matches DROP CONSTRAINT IF EXISTS matches_points_per_game_check;
ALTER TABLE matches ADD CONSTRAINT matches_points_per_game_check CHECK (points_per_game IN (11,15,21,25));
ALTER TABLE matches ADD COLUMN vb_variant text CHECK (vb_variant IN ('INDOOR','BEACH'));
ALTER TABLE matches ADD COLUMN team_size smallint CHECK (team_size BETWEEN 1 AND 9);
ALTER TABLE matches ADD COLUMN vb_mode text CHECK (vb_mode IN ('ROTATION','FIXED'));
ALTER TABLE matches ADD COLUMN sets_to_win smallint CHECK (sets_to_win IN (1,2,3));
ALTER TABLE matches ADD COLUMN points_per_set smallint CHECK (points_per_set IN (15,21,25));
ALTER TABLE matches ADD COLUMN deciding_set_points smallint CHECK (deciding_set_points BETWEEN 11 AND 25);
ALTER TABLE matches ADD COLUMN libero_enabled boolean NOT NULL DEFAULT false;

-- rosters: roles, guests, team names
ALTER TABLE match_side_players DROP CONSTRAINT IF EXISTS match_side_players_slot_no_check;
ALTER TABLE match_side_players ADD CONSTRAINT match_side_players_slot_no_check CHECK (slot_no BETWEEN 1 AND 14);
ALTER TABLE match_side_players ADD COLUMN role text NOT NULL DEFAULT 'STARTER' CHECK (role IN ('STARTER','BENCH','LIBERO'));
ALTER TABLE match_side_players ADD COLUMN is_guest boolean NOT NULL DEFAULT false;
ALTER TABLE match_side_players ADD COLUMN guest_name text;
ALTER TABLE match_sides ADD COLUMN team_name text;

-- lineups (rotation mode): who stands where at the start of each set
CREATE TABLE match_set_lineups (
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  set_no smallint NOT NULL CHECK (set_no BETWEEN 1 AND 5),
  side_no smallint NOT NULL CHECK (side_no IN (1,2)),
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 6),
  side_player_id uuid NOT NULL REFERENCES match_side_players(id) ON DELETE CASCADE,
  PRIMARY KEY (match_id, set_no, side_no, position),
  UNIQUE (match_id, set_no, side_no, side_player_id)
);

-- substitutions (written by the V-M2 scoring engine)
CREATE TABLE match_substitutions (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  set_no smallint NOT NULL CHECK (set_no BETWEEN 1 AND 5),
  side_no smallint NOT NULL CHECK (side_no IN (1,2)),
  out_side_player_id uuid NOT NULL REFERENCES match_side_players(id) ON DELETE CASCADE,
  in_side_player_id uuid NOT NULL REFERENCES match_side_players(id) ON DELETE CASCADE,
  at_rally integer NOT NULL DEFAULT 0,
  is_libero boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX match_substitutions_match_idx ON match_substitutions(match_id, set_no);

-- rally detail for volleyball (used from V-M2)
ALTER TABLE rally_events ADD COLUMN vb_action text;
ALTER TABLE rally_events ADD COLUMN actor_player_id uuid REFERENCES players(id);
ALTER TABLE rally_events ADD COLUMN assist_player_id uuid REFERENCES players(id);
ALTER TABLE rally_events ADD COLUMN dig_player_id uuid REFERENCES players(id);
ALTER TABLE rally_events ADD COLUMN reception_quality smallint CHECK (reception_quality BETWEEN 0 AND 3);
ALTER TABLE rally_events ADD COLUMN rotation jsonb;
