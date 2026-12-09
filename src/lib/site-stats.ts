import type { D1Database } from '@cloudflare/workers-types';
import { readEdgeCache, deleteEdgeCacheKeys, type CatalogCacheContext } from './catalog-cache';

const SITE_VIEW_KEY = 'site_views';
const SITE_VISIT_SLUG = '__site__';
const SITE_VISIT_ACTION = 'site_view';
const SITE_VISIT_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
const INTERACTION_RETENTION_MS = 48 * 60 * 60 * 1000; // 48 hours for transient view logs
const SITE_STATS_CACHE_NS = 'site-stats-v1';
const SITE_STATS_TTL_SECONDS = 60;

async function sha256Hex(input: string): Promise<string> {
    const data = new TextEncoder().encode(input);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hashBuffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function getClientIp(request: Request): string {
    const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
    if (cfIp) return cfIp;

    const xForwardedFor = request.headers.get('X-Forwarded-For');
    if (xForwardedFor) {
        const first = xForwardedFor.split(',')[0]?.trim();
        if (first) return first;
    }

    return 'local';
}

/**
 * Derives a privacy-preserving visitor identity hash from IP + UA bucket + scope.
 * Unlike a cookie-based visitor_id, clearing cookies cannot bypass deduplication.
 */
export async function getClientIdentityHash(request: Request, scope: string): Promise<string> {
    const ip = getClientIp(request);
    const ua = (request.headers.get('user-agent') || '').trim().slice(0, 128);
    return sha256Hex(`${scope}|${ip}|${ua}`);
}

export function isSameOriginRequest(request: Request): boolean {
    const secFetchSite = request.headers.get('sec-fetch-site');
    if (secFetchSite && secFetchSite === 'cross-site') {
        return false;
    }

    const origin = request.headers.get('origin');
    if (origin) {
        try {
            const expectedOrigin = new URL(request.url).origin;
            if (origin !== expectedOrigin) return false;
        } catch {
            return false;
        }
    }

    return true;
}

export async function getSiteViewCount(
    db: D1Database | undefined,
    cache?: CatalogCacheContext,
): Promise<number | null> {
    if (!db) return null;

    const load = async (): Promise<number | null> => {
        try {
            const row = await db
                .prepare('SELECT value FROM site_stats WHERE key = ?')
                .bind(SITE_VIEW_KEY)
                .first<{ value: number }>();
            return typeof row?.value === 'number' && Number.isFinite(row.value) ? row.value : 0;
        } catch (error) {
            if (/no such table:\s*site_stats\b/i.test(String(error))) {
                return null;
            }
            console.error('Failed to read site view count from D1:', error);
            return null;
        }
    };

    return readEdgeCache(
        cache,
        SITE_STATS_CACHE_NS,
        [SITE_VIEW_KEY],
        SITE_STATS_TTL_SECONDS,
        load,
        (value) => value !== null,
    );
}

export async function recordSiteVisit(
    db: D1Database,
    ipHash: string,
    cache?: CatalogCacheContext,
): Promise<{ views: number; incremented: boolean }> {
    const now = Date.now();
    const windowStart = now - SITE_VISIT_WINDOW_MS;

    const existing = await db
        .prepare(
            'SELECT 1 FROM interactions WHERE slug = ? AND action_type = ? AND ip_hash = ? AND created_at > ? LIMIT 1',
        )
        .bind(SITE_VISIT_SLUG, SITE_VISIT_ACTION, ipHash, windowStart)
        .first();

    if (existing) {
        const row = await db
            .prepare('SELECT value FROM site_stats WHERE key = ?')
            .bind(SITE_VIEW_KEY)
            .first<{ value: number }>();
        return { views: row?.value ?? 0, incremented: false };
    }

    const statements = [
        db
            .prepare('INSERT INTO interactions (slug, action_type, ip_hash, created_at) VALUES (?, ?, ?, ?)')
            .bind(SITE_VISIT_SLUG, SITE_VISIT_ACTION, ipHash, now),
        db
            .prepare(
                `INSERT INTO site_stats (key, value, updated_at) VALUES (?, 1, ?)
                 ON CONFLICT(key) DO UPDATE SET value = value + 1, updated_at = excluded.updated_at
                 RETURNING value`,
            )
            .bind(SITE_VIEW_KEY, now),
    ];

    // Opportunistic cleanup of expired transient view logs to prevent unbounded table growth
    if (now % 20 === 0) {
        statements.push(
            db
                .prepare("DELETE FROM interactions WHERE action_type IN ('view', 'site_view') AND created_at < ?")
                .bind(now - INTERACTION_RETENTION_MS),
        );
    }

    const results = await db.batch(statements);
    const updatedRow = results[1]?.results?.[0] as { value?: number } | undefined;
    const views = typeof updatedRow?.value === 'number' ? updatedRow.value : 1;

    if (cache) {
        await deleteEdgeCacheKeys(cache, SITE_STATS_CACHE_NS, [[SITE_VIEW_KEY]]);
    }

    return { views, incremented: true };
}
