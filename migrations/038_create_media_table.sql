-- Uploaded media stored on our own server (MEDIA_DIR), one row per file
-- `<id>.<ext>`. Records the owner so account deletion removes the user's files,
-- and the upload time for the periodic cleanup of unreferenced files.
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
