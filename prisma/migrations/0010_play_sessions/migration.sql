-- Play sessions (TOURNAMENTS.md section 12), follows, scorer nomination and handover
CREATE TABLE play_sessions (
  id uuid PRIMARY KEY,
  creator_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL,
  sport_code text NOT NULL REFERENCES sports(code),
  venue text,
  starts_at timestamptz,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  visibility text NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE','PUBLIC')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX play_sessions_creator_idx ON play_sessions(creator_id, created_at DESC);

CREATE TABLE session_members (
  session_id uuid NOT NULL REFERENCES play_sessions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('MEMBER','SCORER')),
  status text NOT NULL DEFAULT 'INVITED' CHECK (status IN ('INVITED','ACCEPTED','DECLINED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, user_id)
);
CREATE INDEX session_members_user_idx ON session_members(user_id);

CREATE TABLE follows (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  target_type text NOT NULL CHECK (target_type IN ('SESSION','TOURNAMENT')),
  target_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, target_type, target_id)
);
CREATE INDEX follows_target_idx ON follows(target_type, target_id);

ALTER TABLE matches
  ADD COLUMN session_id uuid REFERENCES play_sessions(id),
  ADD COLUMN queue_pos integer,
  ADD COLUMN pending_scorer_user_id uuid REFERENCES users(id),
  ADD COLUMN pending_scorer_by uuid REFERENCES users(id);
CREATE INDEX matches_session_idx ON matches(session_id, queue_pos);

ALTER TABLE rally_audit_log ALTER COLUMN rally_id DROP NOT NULL;
ALTER TABLE rally_audit_log DROP CONSTRAINT rally_audit_log_action_check;
ALTER TABLE rally_audit_log ADD CONSTRAINT rally_audit_log_action_check CHECK (action IN ('ADD','UNDO','EDIT','HANDOVER'));
