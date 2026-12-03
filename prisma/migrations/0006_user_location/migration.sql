-- Onboarding location capture: coarse (2 decimals, ~1 km) coordinates for privacy; city_id stays the source of truth.
ALTER TABLE users ADD COLUMN lat numeric(5,2), ADD COLUMN lng numeric(5,2);
