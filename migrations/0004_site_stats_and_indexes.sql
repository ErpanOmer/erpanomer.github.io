-- Migration 0004: Replace KV site_views with atomic D1 storage & optimize lookup/covering indexes.

CREATE TABLE IF NOT EXISTS site_stats (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO site_stats (key, value, updated_at)
VALUES ('site_views', 0, 0);

-- Composite index for fast rate-limiting / deduplication checks in interactions
CREATE INDEX IF NOT EXISTS idx_interactions_lookup
ON interactions(slug, action_type, ip_hash, created_at DESC);

-- Covering indexes for published sidebar queries
CREATE INDEX IF NOT EXISTS idx_posts_sidebar_recent_cov
ON posts(draft, deleted_at, pub_date DESC, slug, title, views);

CREATE INDEX IF NOT EXISTS idx_posts_sidebar_popular_cov
ON posts(draft, deleted_at, views DESC, pub_date DESC, slug, title);
