-- Etappe A2: Strukturierte Anreise/Abreise (Tag + grobes Tageszeit-Raster) additiv.
-- Bestehende Freitext-Angaben (arrival, departure) bleiben unverändert erhalten und
-- werden nie automatisch in das Raster übersetzt.
ALTER TABLE registrations ADD COLUMN arrival_day TEXT NOT NULL DEFAULT '';
ALTER TABLE registrations ADD COLUMN arrival_slot TEXT NOT NULL DEFAULT '';
ALTER TABLE registrations ADD COLUMN departure_day TEXT NOT NULL DEFAULT '';
ALTER TABLE registrations ADD COLUMN departure_slot TEXT NOT NULL DEFAULT '';
ALTER TABLE registrations ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
