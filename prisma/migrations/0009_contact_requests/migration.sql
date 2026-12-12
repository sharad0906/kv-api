-- Selector contact requests: contact only via an in-app request accepted by the player (or the parent of a minor)
CREATE TABLE contact_requests (
  id uuid PRIMARY KEY,
  selector_user_id uuid NOT NULL REFERENCES users(id),
  player_id uuid NOT NULL REFERENCES players(id),
  message text,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','DECLINED')),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (selector_user_id, player_id)
);
CREATE INDEX contact_requests_player_idx ON contact_requests(player_id, status);
