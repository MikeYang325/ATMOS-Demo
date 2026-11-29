ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'app' CHECK(kind IN ('app', 'content'));
ALTER TABLE versions ADD COLUMN markdown TEXT;
