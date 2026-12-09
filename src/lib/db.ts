import type { D1Database } from "@cloudflare/workers-types";

// Type definition for Post from DB
export interface DBPost {
    slug: string;
    title?: string;
    description?: string;
    pub_date?: number;
    last_modified?: number;
    author?: string;
    cover?: string;
    tags?: string; // JSON string
    draft?: number;
    views?: number;
    likes?: number;
    deleted_at?: number | null;
    userHasLiked?: boolean;
}

export interface PostStatsSnapshot {
    views: number;
    likes: number;
    userHasLiked: boolean;
}

export interface StatMutationResult extends PostStatsSnapshot {
    updated: boolean;
    found: boolean;
}

const VIEW_RATE_LIMIT_MS = 15 * 60 * 1000; // 15 minutes
const INTERACTION_RETENTION_MS = 48 * 60 * 60 * 1000; // 48 hours

// Helper to hash Visitor ID / Identifier for privacy
export async function hashIdentifier(identifier: string): Promise<string> {
    const encoder = new TextEncoder();
    const data = encoder.encode(identifier);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Fetches lightweight post stats (never loads content/html_content) in a single batched round-trip.
 */
export async function getPost(
    db: D1Database,
    slug: string,
    idHash?: string,
): Promise<DBPost | null> {
    if (idHash) {
        const [postRes, likeRes] = await db.batch([
            db
                .prepare(
                    "SELECT slug, views, likes, draft, deleted_at FROM posts WHERE slug = ? AND deleted_at IS NULL",
                )
                .bind(slug),
            db
                .prepare(
                    "SELECT 1 FROM interactions WHERE slug = ? AND action_type = 'like' AND ip_hash = ? LIMIT 1",
                )
                .bind(slug, idHash),
        ]);

        const post = (postRes.results[0] as DBPost | undefined) ?? null;
        if (!post) return null;
        post.userHasLiked = likeRes.results.length > 0;
        return post;
    }

    const post = await db
        .prepare(
            "SELECT slug, views, likes, draft, deleted_at FROM posts WHERE slug = ? AND deleted_at IS NULL",
        )
        .bind(slug)
        .first<DBPost>();

    if (!post) return null;
    post.userHasLiked = false;
    return post;
}

export async function incrementView(
    db: D1Database,
    slug: string,
    idHash: string,
): Promise<StatMutationResult> {
    const now = Date.now();
    const fifteenMinutesAgo = now - VIEW_RATE_LIMIT_MS;

    // 1st round-trip (batched): check post existence, recent view, and like status
    const [postRes, recentRes, likeRes] = await db.batch([
        db
            .prepare(
                "SELECT slug, views, likes FROM posts WHERE slug = ? AND draft = 0 AND deleted_at IS NULL",
            )
            .bind(slug),
        db
            .prepare(
                "SELECT 1 FROM interactions WHERE slug = ? AND action_type = 'view' AND ip_hash = ? AND created_at > ? LIMIT 1",
            )
            .bind(slug, idHash, fifteenMinutesAgo),
        db
            .prepare(
                "SELECT 1 FROM interactions WHERE slug = ? AND action_type = 'like' AND ip_hash = ? LIMIT 1",
            )
            .bind(slug, idHash),
    ]);

    const post = postRes.results[0] as { views?: number; likes?: number } | undefined;
    if (!post) {
        return { views: 0, likes: 0, userHasLiked: false, updated: false, found: false };
    }

    const userHasLiked = likeRes.results.length > 0;
    if (recentRes.results.length > 0) {
        return {
            views: post.views || 0,
            likes: post.likes || 0,
            userHasLiked,
            updated: false,
            found: true,
        };
    }

    // 2nd round-trip (batched): insert view log + atomic increment with RETURNING
    const statements = [
        db
            .prepare(
                "INSERT INTO interactions (slug, action_type, ip_hash, created_at) VALUES (?, 'view', ?, ?)",
            )
            .bind(slug, idHash, now),
        db
            .prepare(
                "UPDATE posts SET views = views + 1, updated_at = ? WHERE slug = ? AND deleted_at IS NULL RETURNING views, likes",
            )
            .bind(now, slug),
    ];

    if (now % 20 === 0) {
        statements.push(
            db
                .prepare(
                    "DELETE FROM interactions WHERE action_type IN ('view', 'site_view') AND created_at < ?",
                )
                .bind(now - INTERACTION_RETENTION_MS),
        );
    }

    const writeResults = await db.batch(statements);
    const updatedRow = writeResults[1]?.results?.[0] as
        | { views?: number; likes?: number }
        | undefined;

    return {
        views: updatedRow?.views ?? (post.views || 0) + 1,
        likes: updatedRow?.likes ?? (post.likes || 0),
        userHasLiked,
        updated: true,
        found: true,
    };
}

export async function toggleLike(
    db: D1Database,
    slug: string,
    idHash: string,
): Promise<StatMutationResult> {
    const now = Date.now();

    const [postRes, existingLikeRes] = await db.batch([
        db
            .prepare(
                "SELECT slug, views, likes FROM posts WHERE slug = ? AND draft = 0 AND deleted_at IS NULL",
            )
            .bind(slug),
        db
            .prepare(
                "SELECT 1 FROM interactions WHERE slug = ? AND action_type = 'like' AND ip_hash = ? LIMIT 1",
            )
            .bind(slug, idHash),
    ]);

    const post = postRes.results[0] as { views?: number; likes?: number } | undefined;
    if (!post) {
        return { views: 0, likes: 0, userHasLiked: false, updated: false, found: false };
    }

    if (existingLikeRes.results.length > 0) {
        return {
            views: post.views || 0,
            likes: post.likes || 0,
            userHasLiked: true,
            updated: false,
            found: true,
        };
    }

    const writeResults = await db.batch([
        db
            .prepare(
                "INSERT INTO interactions (slug, action_type, ip_hash, created_at) VALUES (?, 'like', ?, ?)",
            )
            .bind(slug, idHash, now),
        db
            .prepare(
                "UPDATE posts SET likes = likes + 1, updated_at = ? WHERE slug = ? AND deleted_at IS NULL RETURNING views, likes",
            )
            .bind(now, slug),
    ]);

    const updatedRow = writeResults[1]?.results?.[0] as
        | { views?: number; likes?: number }
        | undefined;

    return {
        views: updatedRow?.views ?? (post.views || 0),
        likes: updatedRow?.likes ?? (post.likes || 0) + 1,
        userHasLiked: true,
        updated: true,
        found: true,
    };
}

// Sync function to upsert post data from Markdown
export async function syncPost(
    db: D1Database,
    data: {
        slug: string;
        title: string;
        description: string;
        pubDate: Date;
        lastModified?: Date;
        author: string;
        cover?: string;
        tags: string[];
        draft: boolean;
    },
) {
    const now = Date.now();

    await db
        .prepare(
            `INSERT INTO posts (slug, title, description, pub_date, last_modified, author, cover, tags, draft, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(slug) DO UPDATE SET
               title = excluded.title,
               description = excluded.description,
               pub_date = excluded.pub_date,
               last_modified = excluded.last_modified,
               author = excluded.author,
               cover = excluded.cover,
               tags = excluded.tags,
               draft = excluded.draft,
               updated_at = excluded.updated_at`,
        )
        .bind(
            data.slug,
            data.title,
            data.description,
            data.pubDate.getTime(),
            data.lastModified ? data.lastModified.getTime() : now,
            data.author,
            data.cover || "",
            JSON.stringify(data.tags),
            data.draft ? 1 : 0,
            now,
        )
        .run();
}

function getPublishedPostListWhere(excludeSlug?: string) {
    const conditions = [
        "draft = 0",
        "deleted_at IS NULL",
        "title IS NOT NULL",
        "title <> ''",
    ];
    const binds: unknown[] = [];

    if (excludeSlug) {
        conditions.push("slug <> ?");
        binds.push(excludeSlug);
    }

    return {
        where: conditions.join(" AND "),
        binds,
    };
}

export async function getRecentPosts(
    db: D1Database,
    limit: number = 3,
    excludeSlug?: string,
): Promise<DBPost[]> {
    const { where, binds } = getPublishedPostListWhere(excludeSlug);
    const { results } = await db
        .prepare(
            `SELECT slug, title, pub_date, views
             FROM posts
             WHERE ${where}
             ORDER BY pub_date DESC
             LIMIT ?`,
        )
        .bind(...binds, limit)
        .all<DBPost>();
    return results;
}

export async function getPopularPosts(
    db: D1Database,
    limit: number = 3,
    excludeSlug?: string,
): Promise<DBPost[]> {
    const { where, binds } = getPublishedPostListWhere(excludeSlug);
    const { results } = await db
        .prepare(
            `SELECT slug, title, pub_date, views
             FROM posts
             WHERE ${where}
             ORDER BY views DESC, pub_date DESC
             LIMIT ?`,
        )
        .bind(...binds, limit)
        .all<DBPost>();
    return results;
}
