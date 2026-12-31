ALTER TABLE checklist_schedules ADD COLUMN is_important INTEGER NOT NULL DEFAULT 0
  CHECK (is_important IN (0, 1));

ALTER TABLE checklist_schedules ADD COLUMN is_urgent INTEGER NOT NULL DEFAULT 0
  CHECK (is_urgent IN (0, 1));
