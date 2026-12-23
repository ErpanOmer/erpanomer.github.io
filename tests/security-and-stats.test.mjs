import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

async function loadModules() {
    const result = await build({
        stdin: {
            resolveDir: process.cwd(),
            sourcefile: 'test-entry.ts',
            contents: `
                export { sanitizeHtml, renderAndSanitizePostHtml, extractHeadingsAndInjectIds } from './src/lib/sanitize-html.ts';
                export { getSiteViewCount, recordSiteVisit, isSameOriginRequest } from './src/lib/site-stats.ts';
                export { proxyRequest, resetProxyRateLimitStore } from './src/utils/proxy.ts';
                export { requireAdmin } from './src/lib/admin-auth.ts';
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

const mods = await loadModules();
const {
    sanitizeHtml,
    renderAndSanitizePostHtml,
    extractHeadingsAndInjectIds,
    getSiteViewCount,
    recordSiteVisit,
    isSameOriginRequest,
    proxyRequest,
    resetProxyRateLimitStore,
    requireAdmin,
} = mods;

function createD1Adapter(sqlite) {
    return {
        prepare(sql) {
            return {
                bind(...args) {
                    return {
                        sql,
                        args,
                        async first() {
                            return sqlite.prepare(sql).get(...args) ?? null;
                        },
                        async all() {
                            return { results: sqlite.prepare(sql).all(...args), success: true };
                        },
                        async run() {
                            const info = sqlite.prepare(sql).run(...args);
                            return { success: true, meta: { changes: info.changes } };
                        },
                    };
                },
            };
        },
        async batch(statements) {
            return statements.map(({ sql, args }) => {
                const stmt = sqlite.prepare(sql);
                if (/^\s*(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
                    return { results: stmt.all(...args), success: true };
                }
                const info = stmt.run(...args);
                return { results: [], success: true, meta: { changes: info.changes } };
            });
        },
    };
}

test('sanitizeHtml strips XSS vectors and renderAndSanitizePostHtml safely compiles Markdown fallback', () => {
    const dirty = [
        '<h2>安全测试</h2>',
        '<script>alert("xss")</script>',
        '<img src="https://example.com/a.png" onerror="alert(1)" alt="ok">',
        '<a href="javascript:alert(1)">bad</a>',
        '<a href="https://example.com" target="_blank">good</a>',
        '<iframe src="https://evil.com"></iframe>',
    ].join('');

    const clean = sanitizeHtml(dirty);
    assert.ok(!clean.includes('<script'));
    assert.ok(!clean.includes('onerror='));
    assert.ok(!clean.includes('javascript:'));
    assert.ok(!clean.includes('<iframe'));
    assert.ok(clean.includes('<h2>安全测试</h2>'));
    assert.ok(clean.includes('rel="noopener noreferrer"'));

    const mdHtml = renderAndSanitizePostHtml('', '# 中文标题\n\n**加粗** <script>evil()</script>');
    assert.ok(mdHtml.includes('<h1>中文标题</h1>'));
    assert.ok(mdHtml.includes('<strong>加粗</strong>'));
    assert.ok(!mdHtml.includes('<script'));
});

test('extractHeadingsAndInjectIds produces deterministic CJK slugs and deduplicates repeats', () => {
    const html = '<h2>前端架构</h2><p>text</p><h2>前端架构</h2><h3>Hello World!</h3>';
    const first = extractHeadingsAndInjectIds(html);
    const second = extractHeadingsAndInjectIds(html);

    assert.deepEqual(first, second);
    assert.equal(first.headings.length, 3);
    assert.equal(first.headings[0].slug, '前端架构');
    assert.equal(first.headings[1].slug, '前端架构-2');
    assert.equal(first.headings[2].slug, 'hello-world');
    assert.ok(first.html.includes('id="前端架构"'));
    assert.ok(first.html.includes('id="前端架构-2"'));
});

test('D1 site_stats increments atomically and deduplicates within 24 hours without KV', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
        CREATE TABLE site_stats (key TEXT PRIMARY KEY, value INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
        INSERT INTO site_stats (key, value, updated_at) VALUES ('site_views', 100, 0);
        CREATE TABLE interactions (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL, action_type TEXT NOT NULL, ip_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
    `);
    const db = createD1Adapter(sqlite);
    try {
        assert.equal(await getSiteViewCount(db), 100);

        const r1 = await recordSiteVisit(db, 'visitor-hash-a');
        assert.deepEqual(r1, { views: 101, incremented: true });

        const r2 = await recordSiteVisit(db, 'visitor-hash-a');
        assert.deepEqual(r2, { views: 101, incremented: false });

        const r3 = await recordSiteVisit(db, 'visitor-hash-b');
        assert.deepEqual(r3, { views: 102, incremented: true });

        assert.equal(await getSiteViewCount(db), 102);
    } finally {
        sqlite.close();
    }

    assert.equal(
        isSameOriginRequest(
            new Request('https://erpanomer.nurverse.com/api/stats/site', {
                method: 'POST',
                headers: { Origin: 'https://erpanomer.nurverse.com' },
            }),
        ),
        true,
    );
    assert.equal(
        isSameOriginRequest(
            new Request('https://erpanomer.nurverse.com/api/stats/site', {
                method: 'POST',
                headers: { Origin: 'https://evil.example' },
            }),
        ),
        false,
    );
});

test('proxyRequest blocks SSRF, strips sensitive headers, and enforces zero-KV rate limiting', async () => {
    resetProxyRateLimitStore();
    const target = { name: 'leetcode', origin: 'https://leetcode-3d8.pages.dev' };

    for (const badPath of ['//evil.com/steal', 'https://evil.com/steal', '/\\evil.com']) {
        const res = await proxyRequest(
            new Request('https://erpanomer.nurverse.com/projects/leetcode/'),
            target,
            badPath,
            { cache: null },
        );
        assert.equal(res.statusCode, 400);
    }

    const originalFetch = globalThis.fetch;
    let capturedHeaders = null;
    globalThis.fetch = async (_url, init) => {
        capturedHeaders = new Headers(init?.headers);
        return new Response('ok', {
            status: 200,
            headers: {
                'Content-Type': 'text/html',
                'Set-Cookie': 'upstream=secret; Path=/',
            },
        });
    };

    try {
        const req = new Request('https://erpanomer.nurverse.com/projects/leetcode/index.html', {
            headers: {
                Cookie: 'session=top-secret',
                Authorization: 'Bearer super-secret',
                Accept: 'text/html',
                'CF-Connecting-IP': '203.0.113.10',
            },
        });
        const ok1 = await proxyRequest(req, target, '/index.html', {
            cache: null,
            rateLimitPerMinute: 2,
        });
        assert.ok(ok1.response);
        assert.equal(capturedHeaders.get('cookie'), null);
        assert.equal(capturedHeaders.get('authorization'), null);
        assert.equal(capturedHeaders.get('accept'), 'text/html');
        assert.equal(ok1.response.headers.get('set-cookie'), null);

        const ok2 = await proxyRequest(req, target, '/index.html', {
            cache: null,
            rateLimitPerMinute: 2,
        });
        assert.ok(ok2.response);

        const limited = await proxyRequest(req, target, '/index.html', {
            cache: null,
            rateLimitPerMinute: 2,
        });
        assert.equal(limited.statusCode, 429);
    } finally {
        globalThis.fetch = originalFetch;
        resetProxyRateLimitStore();
    }
});

test('requireAdmin enforces secret token, fails closed in prod, and supports localhost dev fallback', async () => {
    const prodReq = (token) =>
        new Request('https://erpanomer.nurverse.com/api/admin/health', {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
    const localReq = (token) =>
        new Request('http://127.0.0.1:8787/api/admin/health', {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
        });

    assert.equal((await requireAdmin(prodReq(null), { WEBSITE_ADMIN_TOKEN: 'real-secret' }))?.status, 401);
    assert.equal((await requireAdmin(prodReq('wrong'), { WEBSITE_ADMIN_TOKEN: 'real-secret' }))?.status, 401);
    assert.equal(
        (await requireAdmin(localReq('dev-website-admin-token'), { WEBSITE_ADMIN_TOKEN: 'real-secret' }))?.status,
        401,
    );
    assert.equal(
        await requireAdmin(prodReq('real-secret'), {
            WEBSITE_ADMIN_TOKEN: { get: async () => 'real-secret' },
        }),
        null,
    );
    assert.equal((await requireAdmin(prodReq('dev-website-admin-token'), {}))?.status, 503);
    assert.equal(await requireAdmin(localReq('dev-website-admin-token'), {}), null);
});

test('sanitizeHtml and renderAndSanitizePostHtml preserve D1 Shiki/hljs inline code highlighting styles', () => {
    const sample =
        '<pre class="astro-code github-dark" style="background-color:#24292e;color:#e1e4e8; overflow-x: auto;" tabindex="0" data-language="typescript"><code><span class="line"><span class="hljs-comment" style="color:#8b949e;font-style:italic">// comment</span></span>\n<span class="line"><span class="hljs-keyword" style="color:#ff7b72">const</span> x = 1;</span></code></pre>';

    for (const output of [sanitizeHtml(sample), renderAndSanitizePostHtml(sample, null)]) {
        assert.ok(output.includes('class="astro-code github-dark"'));
        assert.ok(output.includes('data-language="typescript"'));
        assert.ok(output.includes('style="background-color:#24292e;color:#e1e4e8; overflow-x: auto;"'));
        assert.ok(output.includes('style="color:#8b949e;font-style:italic"'));
        assert.ok(output.includes('style="color:#ff7b72"'));
    }
});

test('proxyRequest clones immutable headers on Cache API hits so Astro can safely mutate headers', async () => {
    const target = { name: 'leetcode', origin: 'https://leetcode-3d8.pages.dev' };
    const cachedBody = 'console.log("cached");';
    const immutableResponse = new Response(cachedBody, {
        status: 200,
        headers: {
            'Content-Type': 'application/javascript',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Proxy-By': 'Astro-SSR',
        },
    });
    // Simulate Cloudflare Workers Cache API immutable Headers guard
    immutableResponse.headers.set = () => {
        throw new TypeError("Can't modify immutable headers.");
    };
    immutableResponse.headers.append = () => {
        throw new TypeError("Can't modify immutable headers.");
    };

    const fakeCache = {
        async match() {
            return immutableResponse;
        },
        async put() {},
    };

    const result = await proxyRequest(
        new Request('https://erpanomer.nurverse.com/projects/leetcode/assets/test.js'),
        target,
        '/assets/test.js',
        { cache: fakeCache },
    );

    assert.ok(result.response);
    assert.equal(result.response.status, 200);
    assert.doesNotThrow(() => {
        result.response.headers.set('X-Test-Mutable', '1');
    });
    assert.equal(result.response.headers.get('X-Test-Mutable'), '1');
    assert.equal(result.response.headers.get('X-Proxy-By'), 'Astro-SSR');
    assert.equal(await result.response.text(), cachedBody);
});
