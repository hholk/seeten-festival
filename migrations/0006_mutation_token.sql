-- Etappe B Nachbesserung: atomarer CAS-Gate-Token für Todos/Listen.
ALTER TABLE todos ADD COLUMN mutation_token TEXT;
ALTER TABLE todo_lists ADD COLUMN mutation_token TEXT;
