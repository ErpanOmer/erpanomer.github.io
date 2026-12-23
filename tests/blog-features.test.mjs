import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

async function loadModules() {
    const result = await build({
        stdin: {
            resolveDir: process.cwd(),
            sourcefile: 'blog-features-test-entry.ts',
            contents: `
                export { queryAdjacentPosts } from './src/lib/public-posts.ts';
                export {
                    BLOG_LIST_STATE_KEY,
                    BLOG_LIST_STATE_TTL_MS,
                    isBlogPath,
                    saveBlogListState,
                    readBlogListState,
                    clearBlogListState,
                    markBlogListRestoreOnLoad,
                    shouldRestoreBlogListState,
                } from './src/lib/blog-list-state.ts';
            `,
        },
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        mainFields: ['module', 'main'],
        alias: { '@': path.resolve(process.cwd(), 'src') },
        write: false,
    });
    const code = result.outputFiles[0].text;
    const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
    return import(dataUrl);
}

const {
    queryAdjacentPosts,
    BLOG_LIST_STATE_KEY,
    BLOG_LIST_STATE_TTL_MS,
    isBlogPath,
    saveBlogListState,
    readBlogListState,
    clearBlogListState,
    markBlogListRestoreOnLoad,
    shouldRestoreBlogListState,
} = await loadModules();

function createMemoryStorage() {
    const store = new Map();
    return {
        getItem(key) {
            return store.has(key) ? store.get(key) : null;
        },
        setItem(key, value) {
            store.set(key, String(value));
        },
        removeItem(key) {
            store.delete(key);
        },
    };
}

function createD1Adapter(sqlite) {
    return {
        prepare(sql) {
            return {
                bind(...args) {
                    return {
                        async all() {
                            return { results: sqlite.prepare(sql).all(...args), success: true };
                        },
                    };
                },
            };
        },
    };
}

test('queryAdjacentPosts orders merged D1 and static posts by latest and handles ties/boundaries', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
        CREATE TABLE posts (
            slug TEXT PRIMARY KEY,
            title TEXT,
            description TEXT,
            pub_date INTEGER,
            last_modified INTEGER,
            author TEXT,
            cover TEXT,
            tags TEXT,
            draft INTEGER,
            views INTEGER,
            likes INTEGER,
            deleted_at INTEGER
        );
    `);

    const insert = sqlite.prepare(
        `INSERT INTO posts (slug, title, description, pub_date, last_modified, author, cover, tags, draft, views, likes, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const tNew = Date.parse('2026-12-10T00:00:00Z');
    const tMid = Date.parse('2026-12-05T00:00:00Z');
    const tOld = Date.parse('2026-12-01T00:00:00Z');

    insert.run('db-newest', 'DB 最新', '', tNew, tNew, 'Erpan', null, '["AI"]', 0, 10, 1, null);
    insert.run('db-draft', '草稿不应出现', '', Date.parse('2026-12-20T00:00:00Z'), null, 'Erpan', null, '[]', 1, 0, 0, null);
    insert.run('db-deleted', '已删除不应出现', '', Date.parse('2026-12-19T00:00:00Z'), null, 'Erpan', null, '[]', 0, 0, 0, 123);
    // Same timestamp as db-mid-z -> slug DESC puts db-mid-z before a-static-mid
    insert.run('db-mid-z', 'DB 中间 Z', '', tMid, tMid, 'Erpan', null, '[]', 0, 5, 2, null);

    const staticPosts = [
        {
            slug: 'a-static-mid',
            title: 'Static 中间 A',
            description: '',
            pubDate: new Date(tMid).toISOString(),
            lastModified: null,
            author: 'Erpan',
            cover: null,
            tags: [],
            views: null,
            likes: null,
        },
        {
            slug: 'static-oldest',
            title: 'Static 最早',
            description: '',
            pubDate: new Date(tOld).toISOString(),
            lastModified: null,
            author: 'Erpan',
            cover: null,
            tags: [],
            views: null,
            likes: null,
        },
    ];

    const db = createD1Adapter(sqlite);
    try {
        // Order: db-newest -> db-mid-z -> a-static-mid -> static-oldest
        const newest = await queryAdjacentPosts(db, staticPosts, 'db-newest');
        assert.equal(newest.prev, null);
        assert.equal(newest.next?.slug, 'db-mid-z');

        const midZ = await queryAdjacentPosts(db, staticPosts, 'db-mid-z');
        assert.equal(midZ.prev?.slug, 'db-newest');
        assert.equal(midZ.next?.slug, 'a-static-mid');

        const midA = await queryAdjacentPosts(db, staticPosts, 'a-static-mid');
        assert.equal(midA.prev?.slug, 'db-mid-z');
        assert.equal(midA.next?.slug, 'static-oldest');

        const oldest = await queryAdjacentPosts(db, staticPosts, 'static-oldest');
        assert.equal(oldest.prev?.slug, 'a-static-mid');
        assert.equal(oldest.next, null);

        const missing = await queryAdjacentPosts(db, staticPosts, 'non-existent');
        assert.deepEqual(missing, { prev: null, next: null, source: 'combined' });

        // Static fallback without DB
        const fallback = await queryAdjacentPosts(undefined, staticPosts, 'a-static-mid');
        assert.equal(fallback.prev, null);
        assert.equal(fallback.next?.slug, 'static-oldest');
    } finally {
        sqlite.close();
    }
});

test('blog-list-state handles strict blog list <-> detail restoration, expiry, and path scoping', () => {
    assert.equal(isBlogPath('/blog'), true);
    assert.equal(isBlogPath('/blog/'), true);
    assert.equal(isBlogPath('/blog/my-post'), true);
    assert.equal(isBlogPath('/'), false);
    assert.equal(isBlogPath('/projects'), false);
    assert.equal(isBlogPath('/about-me'), false);
    assert.equal(isBlogPath('/tools'), false);
    assert.equal(isBlogPath('/blogger'), false);

    const storage = createMemoryStorage();
    const now = 1_700_000_000_000;
    const sampleState = {
        url: '/blog?tag=AI&sort=views',
        page: {
            items: Array.from({ length: 30 }, (_, i) => ({
                slug: `post-${i + 1}`,
                title: `Post ${i + 1}`,
                description: '',
                pubDate: '2026-12-01T00:00:00.000Z',
                lastModified: null,
                author: 'ErpanOmer',
                cover: null,
                tags: ['AI'],
                views: 100 - i,
                likes: 10,
            })),
            nextCursor: 'cursor-30',
            hasMore: true,
            source: 'combined',
        },
        options: { q: '', tag: 'AI', sort: 'views', includeMeta: true },
        scrollY: 4200,
        clickedSlug: 'post-30',
        clickedViewportTop: 180,
        savedAt: now,
        fromBlogList: true,
        restoreOnLoad: false,
    };

    saveBlogListState(storage, sampleState);
    assert.ok(storage.getItem(BLOG_LIST_STATE_KEY));

    const loaded = readBlogListState(storage, now + 1000);
    assert.equal(loaded?.clickedSlug, 'post-30');
    assert.equal(loaded?.page.items.length, 30);

    // Fresh navigate without restoreOnLoad does NOT restore
    assert.equal(
        shouldRestoreBlogListState(loaded, { currentUrl: '/blog?tag=AI&sort=views', navType: 'navigate', now: now + 1000 }),
        false,
    );
    // Browser back_forward DOES restore
    assert.equal(
        shouldRestoreBlogListState(loaded, { currentUrl: '/blog?tag=AI&sort=views', navType: 'back_forward', now: now + 1000 }),
        true,
    );
    // Mismatched URL does NOT restore
    assert.equal(
        shouldRestoreBlogListState(loaded, { currentUrl: '/blog', navType: 'back_forward', now: now + 1000 }),
        false,
    );
    // In-page back button sets restoreOnLoad = true -> restores even on normal navigate
    const marked = markBlogListRestoreOnLoad(storage, now + 2000);
    assert.equal(
        shouldRestoreBlogListState(marked, { currentUrl: '/blog?tag=AI&sort=views', navType: 'navigate', now: now + 2000 }),
        true,
    );
    // Expired state does NOT restore
    assert.equal(readBlogListState(storage, now + BLOG_LIST_STATE_TTL_MS + 1), null);
    assert.equal(
        shouldRestoreBlogListState(marked, {
            currentUrl: '/blog?tag=AI&sort=views',
            navType: 'back_forward',
            now: now + BLOG_LIST_STATE_TTL_MS + 1,
        }),
        false,
    );

    clearBlogListState(storage);
    assert.equal(storage.getItem(BLOG_LIST_STATE_KEY), null);
});
