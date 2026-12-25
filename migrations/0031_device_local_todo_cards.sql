ALTER TABLE user_devices
  ADD COLUMN local_todo_cards INTEGER NOT NULL DEFAULT 0 CHECK (local_todo_cards IN (0, 1));
