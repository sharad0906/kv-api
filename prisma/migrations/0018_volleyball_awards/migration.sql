-- CC-38 / VB-BE-20..23 (V-M3): volleyball per-match rally stats and awards. Additive; badminton tables and rows unchanged.
CREATE TABLE vb_match_stats (
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  player_id uuid NOT NULL REFERENCES players(id),
  side_no smallint NOT NULL CHECK (side_no IN (1,2)),
  slot_no smallint NOT NULL,
  is_libero boolean NOT NULL DEFAULT false,
  rallies integer NOT NULL DEFAULT 0,
  kills integer NOT NULL DEFAULT 0,
  attack_errors integer NOT NULL DEFAULT 0,
  aces integer NOT NULL DEFAULT 0,
  service_errors integer NOT NULL DEFAULT 0,
  blocks integer NOT NULL DEFAULT 0,
  digs integer NOT NULL DEFAULT 0,
  assists integer NOT NULL DEFAULT 0,
  ball_handling_errors integer NOT NULL DEFAULT 0,
  net_faults integer NOT NULL DEFAULT 0,
  reception_perfect integer NOT NULL DEFAULT 0,
  reception_errors integer NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, player_id)
);
CREATE INDEX vb_match_stats_player_idx ON vb_match_stats(player_id);

CREATE TABLE match_awards (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  award text NOT NULL CHECK (award IN ('MVP','BEST_SMASHER','BEST_BLOCKER','BEST_DEFENDER','BEST_LIBERO','BEST_SETTER')),
  player_id uuid NOT NULL REFERENCES players(id),
  side_no smallint NOT NULL CHECK (side_no IN (1,2)),
  score numeric(8,3) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (match_id, award)
);
CREATE INDEX match_awards_player_idx ON match_awards(player_id, created_at DESC);
