-- Drops the publish queue table with its indexes.
-- Deletes any posts still waiting in it.

DROP TABLE IF EXISTS scheduled_posts;
