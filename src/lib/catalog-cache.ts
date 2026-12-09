// Cache public query results, never HTML, cookies, drafts or visitor-specific state.
// Workers Cache API is per data center; no KV reads/writes or database migration are needed.
export const CATALOG_CACHE_TTL = 60;
const CACHE_VERSION = 'public-catalog-v2';

export type EdgeCacheStore = Pick<Cache, 'match' | 'put'> & Partial<Pick<Cache, 'delete'>>;

export interface CatalogCacheContext {
    origin: string;
    open: () => Promise<EdgeCacheStore>;
}

async function buildCacheKey(origin: string, namespace: string, descriptor: unknown): Promise<string> {
    const bytes = new TextEncoder().encode(JSON.stringify([namespace, descriptor]));
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    const digest = Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('');
    return new URL(`/_catalog-cache/${namespace}/${digest}`, origin).href;
}

export async function readEdgeCache<T>(
    context: CatalogCacheContext | undefined,
    namespace: string,
    descriptor: unknown,
    ttlSeconds: number,
    load: () => Promise<T>,
    shouldCache: (value: T) => boolean,
): Promise<T> {
    if (!context) return load();
    let store: EdgeCacheStore | undefined;
    let key: string | undefined;
    try {
        key = await buildCacheKey(context.origin, namespace, descriptor);
        store = await context.open();
        const hit = await store.match(key);
        if (hit?.ok) {
            const entry = await hit.json() as { expiresAt: number; value: T };
            if (entry.expiresAt > Date.now() && shouldCache(entry.value)) return entry.value;
        }
    } catch (error) {
        // A cache outage must not make a healthy database unavailable.
        console.warn(`Edge cache (${namespace}) read failed:`, error);
    }

    const value = await load(); // Upstream failures propagate; errors/fallbacks are never cached.
    if (store && key && shouldCache(value)) {
        try {
            await store.put(key, Response.json({ expiresAt: Date.now() + ttlSeconds * 1000, value }, {
                headers: { 'Cache-Control': `public, max-age=${ttlSeconds}` },
            }));
        } catch (error) {
            console.warn(`Edge cache (${namespace}) write failed:`, error);
        }
    }
    return value;
}

export async function deleteEdgeCacheKeys(
    context: CatalogCacheContext | undefined,
    namespace: string,
    descriptors: unknown[],
): Promise<void> {
    if (!context || descriptors.length === 0) return;
    try {
        const store = await context.open();
        if (typeof store.delete !== 'function') return;
        await Promise.all(
            descriptors.map(async (descriptor) => {
                const key = await buildCacheKey(context.origin, namespace, descriptor);
                await store.delete!(key);
            }),
        );
    } catch (error) {
        console.warn(`Edge cache (${namespace}) invalidation failed:`, error);
    }
}

export async function readCatalogCache<T extends { source: 'combined' | 'static' }>(
    context: CatalogCacheContext | undefined,
    descriptor: unknown,
    load: () => Promise<T>,
): Promise<T> {
    return readEdgeCache(
        context,
        CACHE_VERSION,
        descriptor,
        CATALOG_CACHE_TTL,
        load,
        (value) => value?.source === 'combined',
    );
}
