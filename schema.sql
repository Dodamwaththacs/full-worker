CREATE TABLE IF NOT EXISTS notes (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	content TEXT NOT NULL,
	file_url TEXT,
	file_key TEXT,
	file_size INTEGER,
	file_type TEXT,
	file_status TEXT NOT NULL DEFAULT 'none',
	created_at TEXT NOT NULL,
	processed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_notes_created_at ON notes(created_at DESC);
