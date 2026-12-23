-- One-time upload links for MCP clients, which have no session: the
-- create_media_upload tool creates one, and the upload that uses it deletes it.
-- Only the SHA-256 hash of the link's token is stored. The media cleanup job
-- deletes expired links.
CREATE TABLE IF NOT EXISTS media_upload_links (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_upload_links_expires_at ON media_upload_links (expires_at);
