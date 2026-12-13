-- CC-35..37 / VB-BE-10..15 (V-M2): volleyball scoring. Additive; badminton rows and behaviour unchanged.
-- playing positions (D-182): informational, optional, separate from the roster role
ALTER TABLE team_members ADD COLUMN playing_position text CHECK (playing_position IN ('SETTER','OUTSIDE_HITTER','MIDDLE_BLOCKER','OPPOSITE','DEFENSIVE_SPECIALIST','LIBERO'));
ALTER TABLE match_side_players ADD COLUMN playing_position text CHECK (playing_position IN ('SETTER','OUTSIDE_HITTER','MIDDLE_BLOCKER','OPPOSITE','DEFENSIVE_SPECIALIST','LIBERO'));

-- rally detail keyed by roster slot (guests have no player row): {server, actor, assist, dig, receiver} as {s: side, n: slotNo}
ALTER TABLE rally_events ADD COLUMN vb jsonb;

-- rally chain (D-183): ordered touches; rally_id is null while the rally is still open
CREATE TABLE rally_touches (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  rally_id uuid REFERENCES rally_events(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  type text NOT NULL CHECK (type IN ('DIG','SET','RECEPTION','ATTACK','BLOCK_TOUCH')),
  side_no smallint NOT NULL CHECK (side_no IN (1,2)),
  slot_no smallint NOT NULL CHECK (slot_no BETWEEN 1 AND 14),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  undone_at timestamptz,
  UNIQUE (match_id, seq)
);
CREATE INDEX rally_touches_rally_idx ON rally_touches(rally_id);

-- timeouts (D-184): 2 per team per set, logged with set, score and time
CREATE TABLE match_timeouts (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  set_no smallint NOT NULL CHECK (set_no BETWEEN 1 AND 5),
  side_no smallint NOT NULL CHECK (side_no IN (1,2)),
  score_side1 smallint NOT NULL,
  score_side2 smallint NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX match_timeouts_match_idx ON match_timeouts(match_id, set_no);

-- substitutions are undone together with the rallies they follow
ALTER TABLE match_substitutions ADD COLUMN undone_at timestamptz;

-- volleyball commentary moments (D-185)
ALTER TABLE commentary_lines DROP CONSTRAINT IF EXISTS commentary_lines_kind_check;
ALTER TABLE commentary_lines ADD CONSTRAINT commentary_lines_kind_check CHECK (kind IN ('RALLY','GAME_POINT','MATCH_POINT','DEUCE','STREAK','COMEBACK','GAME_END','MATCH_END','SET_POINT','SET_END','LONG_RALLY','TIMEOUT','SUBSTITUTION','LIBERO_SWAP','SIDE_SWITCH'));
