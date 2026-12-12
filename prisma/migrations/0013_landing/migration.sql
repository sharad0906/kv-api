-- CC-24 / D-94: error landing zones around the 3x3 grid
ALTER TABLE rally_events ADD COLUMN landing text CHECK (landing IN ('NET','OUT_LEFT','OUT_RIGHT','OUT_LONG','SHORT_SERVE'));
