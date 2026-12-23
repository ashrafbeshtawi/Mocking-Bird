-- Uploaded media in the S3 media bucket, one row per object `<id>.<ext>`.
-- Records the owner so account deletion removes the user's files, and the size
-- and upload time for the per-user quota: the bucket deletes files after
-- MEDIA_RETENTION_DAYS, and the cleanup job deletes their rows.
CREATE TABLE IF NOT EXISTS media (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ext TEXT NOT NULL,
    mime TEXT NOT NULL,
    size BIGINT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_media_user_id ON media (user_id);
CREATE INDEX IF NOT EXISTS idx_media_created_at ON media (created_at);
