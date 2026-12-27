-- Personen getrennt nach Erwachsenen und Kindern; guests_count bleibt die Summe.
ALTER TABLE registrations ADD COLUMN adults INTEGER NOT NULL DEFAULT 1;
ALTER TABLE registrations ADD COLUMN children INTEGER NOT NULL DEFAULT 0;
UPDATE registrations SET adults = guests_count;
-- on = abonniert, off_self = selbst abbestellt, off_admin = vom Orga-Team entfernt
ALTER TABLE invitations ADD COLUMN newsletter TEXT NOT NULL DEFAULT 'on' CHECK (newsletter IN ('on','off_self','off_admin'));
