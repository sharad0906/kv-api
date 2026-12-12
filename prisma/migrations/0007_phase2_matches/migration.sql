-- Phase 2 (P2-A): friendly matches, rallies, commentary, confirmations, rating and career stats.
-- Statuses and enums are text + CHECK (easy to extend). competition_id has no FK until P2-B adds competitions.
ALTER TYPE leaderboard_type ADD VALUE IF NOT EXISTS 'PLAYER_RATING';

CREATE TABLE matches (
  id uuid PRIMARY KEY,
  kind text NOT NULL DEFAULT 'FRIENDLY' CHECK (kind IN ('FRIENDLY','TOURNAMENT')),
  competition_id uuid,
  sport_code text NOT NULL REFERENCES sports(code),
  category text NOT NULL CHECK (category IN ('SINGLES','DOUBLES','MIXED_DOUBLES')),
  status text NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED','LIVE','SUBMITTED','CONFIRMED','DISPUTED','VOIDED')),
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  scorer_user_id uuid REFERENCES users(id),
  court text,
  scheduled_at timestamptz,
  started_at timestamptz,
  ended_at timestamptz,
  submitted_at timestamptz,
  submitted_by_user_id uuid REFERENCES users(id),
  confirmed_at timestamptz,
  winner_side smallint CHECK (winner_side IN (1,2)),
  result_reason text NOT NULL DEFAULT 'COMPLETED' CHECK (result_reason IN ('COMPLETED','RETIREMENT','WALKOVER')),
  result_note text,
  format text NOT NULL DEFAULT 'BEST_OF_3' CHECK (format IN ('SINGLE_GAME','BEST_OF_3','BEST_OF_5')),
  points_per_game smallint NOT NULL DEFAULT 21 CHECK (points_per_game IN (11,15,21)),
  deuce_enabled boolean NOT NULL DEFAULT true,
  fun_commentary boolean NOT NULL DEFAULT true,
  locale text NOT NULL DEFAULT 'en' CHECK (locale IN ('en','hi')),
  rated boolean NOT NULL DEFAULT false,
  player_of_match_id uuid REFERENCES players(id),
  dispute_reason text,
  disputed_by_user_id uuid REFERENCES users(id),
  resolved_by_user_id uuid REFERENCES users(id),
  rally_version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX matches_status_idx ON matches(status, started_at DESC);
CREATE INDEX matches_creator_idx ON matches(created_by_user_id, created_at DESC);
CREATE INDEX matches_scorer_idx ON matches(scorer_user_id) WHERE scorer_user_id IS NOT NULL;

CREATE TABLE match_sides (
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  side_no smallint NOT NULL CHECK (side_no IN (1,2)),
  games_won smallint NOT NULL DEFAULT 0,
  points_won integer NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, side_no)
);

CREATE TABLE match_side_players (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  side_no smallint NOT NULL CHECK (side_no IN (1,2)),
  slot_no smallint NOT NULL CHECK (slot_no IN (1,2)),
  player_id uuid REFERENCES players(id),
  status text NOT NULL DEFAULT 'INVITED' CHECK (status IN ('INVITED','ACCEPTED','DECLINED')),
  parent_approval text NOT NULL DEFAULT 'NOT_REQUIRED' CHECK (parent_approval IN ('NOT_REQUIRED','PENDING','APPROVED','DECLINED')),
  parent_user_id uuid REFERENCES users(id),
  invite_token text UNIQUE,
  invite_phone text,
  invite_name text,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (match_id, side_no, slot_no)
);
CREATE UNIQUE INDEX match_side_players_player_uq ON match_side_players(match_id, player_id) WHERE player_id IS NOT NULL;
CREATE INDEX match_side_players_player_idx ON match_side_players(player_id);

CREATE TABLE match_games (
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  game_no smallint NOT NULL,
  side1_points smallint NOT NULL DEFAULT 0,
  side2_points smallint NOT NULL DEFAULT 0,
  winner_side smallint CHECK (winner_side IN (1,2)),
  PRIMARY KEY (match_id, game_no)
);

CREATE TABLE rally_events (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  game_no smallint NOT NULL,
  seq integer NOT NULL,
  server_player_id uuid REFERENCES players(id),
  last_hitter_player_id uuid REFERENCES players(id),
  shot_type text CHECK (shot_type IN ('SMASH','CLEAR','DROP','NET','DRIVE','LIFT','SERVE')),
  zone_row text CHECK (zone_row IN ('FRONT','MID','BACK')),
  zone_col text CHECK (zone_col IN ('LEFT','CENTRE','RIGHT')),
  result text CHECK (result IN ('WINNER','UNFORCED_ERROR','FORCED_ERROR','SERVICE_FAULT')),
  point_winner_side smallint NOT NULL CHECK (point_winner_side IN (1,2)),
  score_after jsonb NOT NULL,
  undone_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (match_id, seq)
);

CREATE TABLE rally_audit_log (
  id uuid PRIMARY KEY,
  rally_id uuid NOT NULL REFERENCES rally_events(id) ON DELETE CASCADE,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('ADD','UNDO','EDIT')),
  actor_id uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now(),
  before jsonb,
  after jsonb
);
CREATE INDEX rally_audit_match_idx ON rally_audit_log(match_id, at);

CREATE TABLE commentary_lines (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  rally_id uuid REFERENCES rally_events(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('RALLY','GAME_POINT','MATCH_POINT','DEUCE','STREAK','COMEBACK','GAME_END','MATCH_END')),
  tone text NOT NULL CHECK (tone IN ('NEUTRAL','FUN','KIND')),
  text_en text NOT NULL,
  text_hi text,
  retracted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (match_id, seq)
);

CREATE TABLE match_confirmations (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  side_no smallint NOT NULL CHECK (side_no IN (1,2)),
  user_id uuid NOT NULL REFERENCES users(id),
  player_id uuid REFERENCES players(id),
  decision text NOT NULL CHECK (decision IN ('CONFIRM','DISPUTE')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (match_id, side_no)
);

CREATE TABLE player_match_stats (
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  player_id uuid NOT NULL REFERENCES players(id),
  side_no smallint NOT NULL,
  won boolean NOT NULL,
  games_won smallint NOT NULL DEFAULT 0,
  games_lost smallint NOT NULL DEFAULT 0,
  points_won integer NOT NULL DEFAULT 0,
  points_lost integer NOT NULL DEFAULT 0,
  winners integer NOT NULL DEFAULT 0,
  smashes integer NOT NULL DEFAULT 0,
  unforced_errors integer NOT NULL DEFAULT 0,
  forced_errors integer NOT NULL DEFAULT 0,
  service_faults integer NOT NULL DEFAULT 0,
  longest_streak integer NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, player_id)
);
CREATE INDEX player_match_stats_player_idx ON player_match_stats(player_id);

CREATE TABLE rating_history (
  id uuid PRIMARY KEY,
  player_id uuid NOT NULL REFERENCES players(id),
  sport_code text NOT NULL REFERENCES sports(code),
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  rating_before double precision NOT NULL,
  rating_after double precision NOT NULL,
  delta double precision NOT NULL,
  k integer NOT NULL,
  expected double precision NOT NULL,
  margin_mult double precision NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (match_id, player_id)
);
CREATE INDEX rating_history_player_idx ON rating_history(player_id, sport_code, created_at DESC);

CREATE TABLE player_career_stats (
  player_id uuid NOT NULL REFERENCES players(id),
  sport_code text NOT NULL REFERENCES sports(code),
  matches integer NOT NULL DEFAULT 0,
  wins integer NOT NULL DEFAULT 0,
  losses integer NOT NULL DEFAULT 0,
  games_for integer NOT NULL DEFAULT 0,
  games_against integer NOT NULL DEFAULT 0,
  points_for integer NOT NULL DEFAULT 0,
  points_against integer NOT NULL DEFAULT 0,
  smashes integer NOT NULL DEFAULT 0,
  unforced_errors integer NOT NULL DEFAULT 0,
  service_faults integer NOT NULL DEFAULT 0,
  rating double precision NOT NULL DEFAULT 1000,
  rated_matches integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (player_id, sport_code)
);
CREATE INDEX player_career_board_idx ON player_career_stats(sport_code, rated_matches, rating DESC);
