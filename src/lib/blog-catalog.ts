import { getCollection } from 'astro:content';
import type { PostSummary, CatalogOptions } from './public-posts';
import { queryPublicPosts, queryPublicPostMetadata, queryAdjacentPosts, type AdjacentPosts } from './public-posts';
import {
    readCatalogCache,
    deleteEdgeCacheKeys,
    type CatalogCacheContext,
} from './catalog-cache';
import type { D1Database } from '@cloudflare/workers-types';

const CATALOG_CACHE_NS = 'public-catalog-v2';

let staticCatalogPromise: Promise<{ posts: PostSummary[]; revision: string }> | null = null;

async function computeStaticRevision(posts: PostSummary[]): Promise<string> {
    const payload = JSON.stringify(posts);
    const bytes = new TextEncoder().encode(payload);
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash).slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function getStaticCatalog(): Promise<{ posts: PostSummary[]; revision: string }> {
    if (!import.meta.env.PROD) {
        const entries = await getCollection('blog', ({ data }) => !data.draft);
        const posts: PostSummary[] = entries.map(({ slug, data }) => ({
            slug,
            title: data.title,
            description: data.description,
            pubDate: data.pubDate.toISOString(),
            lastModified: data.lastModified?.toISOString() || null,
            author: data.author,
            cover: data.cover || null,
            tags: data.tags,
            views: null,
            likes: null,
        }));
        return { posts, revision: 'dev' };
    }

    if (!staticCatalogPromise) {
        staticCatalogPromise = (async () => {
            const entries = await getCollection('blog', ({ data }) => !data.draft);
            const posts: PostSummary[] = entries.map(({ slug, data }) => ({
                slug,
                title: data.title,
                description: data.description,
                pubDate: data.pubDate.toISOString(),
                lastModified: data.lastModified?.toISOString() || null,
                author: data.author,
                cover: data.cover || null,
                tags: data.tags,
                views: null,
                likes: null,
            }));
            const revision = await computeStaticRevision(posts);
            return { posts, revision };
        })();
    }

    return staticCatalogPromise;
}

export async function getStaticSummaries(): Promise<PostSummary[]> {
    const { posts } = await getStaticCatalog();
    return posts;
}

// Cache is explicitly disabled in development: local D1 edits remain immediately visible.
export function catalogCacheContext(url: URL): CatalogCacheContext | undefined {
    if (!import.meta.env.PROD || typeof caches === 'undefined') return;
    return { origin: url.origin, open: () => caches.open(CATALOG_CACHE_NS) };
}

async function readMetadata(
    db: D1Database | undefined,
    staticPosts: PostSummary[],
    staticRevision: string,
    options: CatalogOptions,
    cache?: CatalogCacheContext,
) {
    // Metadata does not depend on sort, page size, cursor, or the page requesting it.
    return readCatalogCache(
        db ? cache : undefined,
        ['metadata', staticRevision, options.q, options.tag],
        () => queryPublicPostMetadata(db, staticPosts, options, { allowMissingTable: import.meta.env.DEV }),
    );
}

export async function getCatalogMetadata(db: D1Database | undefined, cache?: CatalogCacheContext) {
    const { posts, revision } = await getStaticCatalog();
    const result = await readMetadata(
        db,
        posts,
        revision,
        { q: '', tag: '', sort: 'latest', includeMeta: true },
        cache,
    );
    return result.meta;
}

export async function getCatalog(
    db: D1Database | undefined,
    options: CatalogOptions,
    limit?: number,
    cache?: CatalogCacheContext,
) {
    const { posts: staticPosts, revision } = await getStaticCatalog();
    const pageOptions = { ...options, includeMeta: false };
    const [page, metadata] = await Promise.all([
        readCatalogCache(
            db ? cache : undefined,
            ['page', revision, options.q, options.tag, options.sort, options.cursor || '', limit ?? 12],
            () => queryPublicPosts(db, staticPosts, pageOptions, { allowMissingTable: import.meta.env.DEV, limit }),
        ),
        options.includeMeta ? readMetadata(db, staticPosts, revision, options, cache) : undefined,
    ]);
    if (metadata && metadata.source !== page.source) {
        throw new Error('Catalog data source changed; please retry.');
    }
    return metadata ? { ...page, meta: metadata.meta } : page;
}

export async function getAdjacentPosts(
    db: D1Database | undefined,
    slug: string,
    cache?: CatalogCacheContext,
): Promise<AdjacentPosts> {
    const { posts: staticPosts, revision } = await getStaticCatalog();
    return readCatalogCache(
        db ? cache : undefined,
        ['adjacent', revision, slug],
        () => queryAdjacentPosts(db, staticPosts, slug, { allowMissingTable: import.meta.env.DEV }),
    );
}

/**
 * Purges common catalog & sidebar cache keys in the local PoP after Admin mutations.
 */
export async function invalidateCatalogCache(url: URL): Promise<void> {
    const cache = catalogCacheContext(url);
    if (!cache) return;
    const { revision } = await getStaticCatalog();
    const descriptors: unknown[] = [
        ['metadata', revision, '', ''],
        ['page', revision, '', '', 'latest', '', 12],
        ['page', revision, '', '', 'views', '', 12],
        ['page', revision, '', '', 'likes', '', 12],
        ['page', revision, '', '', 'latest', '', 6],
        ['page', revision, '', '', 'views', '', 9],
        ['page', revision, '', '', 'latest', '', 4],
        ['page', revision, '', '', 'views', '', 4],
        ['page', revision, '', '', 'latest', '', 50],
        ['page', revision, '', '', 'latest', '', 100],
    ];
    await deleteEdgeCacheKeys(cache, CATALOG_CACHE_NS, descriptors);
}
