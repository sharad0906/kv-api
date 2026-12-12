-- CC-21: a user may choose "Player (matches only)" at onboarding (D-161)
ALTER TABLE users ADD COLUMN player_only boolean NOT NULL DEFAULT false;
