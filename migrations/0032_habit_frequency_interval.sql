ALTER TABLE habits ADD COLUMN frequency_interval INTEGER NOT NULL DEFAULT 1
  CHECK (frequency_interval BETWEEN 1 AND 365);
