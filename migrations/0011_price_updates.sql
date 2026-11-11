CREATE TABLE price_update_jobs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	status TEXT NOT NULL CHECK (status IN ('running', 'paused', 'completed')),
	requested INTEGER NOT NULL CHECK (requested > 0),
	interval_minutes INTEGER NOT NULL CHECK (interval_minutes BETWEEN 1 AND 1440),
	created_at TEXT NOT NULL,
	next_run_at TEXT NOT NULL
);

CREATE UNIQUE INDEX price_update_one_active ON price_update_jobs ((1))
	WHERE status IN ('running', 'paused');

CREATE TABLE price_update_items (
	job_id INTEGER NOT NULL REFERENCES price_update_jobs(id),
	product_id TEXT NOT NULL REFERENCES products(id),
	status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done')),
	token TEXT,
	claimed_at TEXT,
	next_attempt_at TEXT NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	last_error TEXT,
	PRIMARY KEY (job_id, product_id)
);

CREATE INDEX price_update_pending ON price_update_items (job_id, status, next_attempt_at, product_id);

CREATE TABLE price_update_cursor (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	last_product_id TEXT
);

INSERT INTO price_update_cursor (id) VALUES (1);
