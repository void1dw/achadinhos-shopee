ALTER TABLE price_update_jobs
ADD COLUMN interval_seconds INTEGER NOT NULL DEFAULT 60
CHECK (interval_seconds BETWEEN 1 AND 86400);

UPDATE price_update_jobs
SET interval_seconds = interval_minutes * 60;
