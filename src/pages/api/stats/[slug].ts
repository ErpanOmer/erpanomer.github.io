import type { APIRoute } from 'astro';
import { getEntry } from 'astro:content';
import { getPost, incrementView, syncPost, toggleLike } from '@/lib/db';
import { getClientIdentityHash, isSameOriginRequest } from '@/lib/site-stats';

const NO_STORE_HEADERS = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
};

function isValidSlug(slug: string | undefined): slug is string {
    return Boolean(slug && slug.length <= 200 && !slug.includes('/') && slug !== '__site__');
}

export const GET: APIRoute = async ({ params, request, locals }) => {
    const { slug } = params;
    if (!isValidSlug(slug)) {
        return new Response(JSON.stringify({ error: 'Invalid slug' }), {
            status: 400,
            headers: NO_STORE_HEADERS,
        });
    }

    const db = locals.runtime?.env?.BLOG_DB;
    if (!db) {
        return new Response(JSON.stringify({ views: 0, likes: 0, userHasLiked: false }), {
            status: 200,
            headers: NO_STORE_HEADERS,
        });
    }

    try {
        const ipHash = await getClientIdentityHash(request, 'post-stats');
        const post = await getPost(db, slug, ipHash);

        return new Response(
            JSON.stringify({
                views: post?.views || 0,
                likes: post?.likes || 0,
                userHasLiked: post?.userHasLiked || false,
            }),
            { status: 200, headers: NO_STORE_HEADERS },
        );
    } catch (error) {
        console.error('Error fetching stats:', error);
        return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
            status: 500,
            headers: NO_STORE_HEADERS,
        });
    }
};

export const POST: APIRoute = async ({ params, request, locals }) => {
    const { slug } = params;
    if (!isValidSlug(slug)) {
        return new Response(JSON.stringify({ error: 'Invalid slug' }), {
            status: 400,
            headers: NO_STORE_HEADERS,
        });
    }

    if (!isSameOriginRequest(request)) {
        return new Response(JSON.stringify({ error: 'Forbidden' }), {
            status: 403,
            headers: NO_STORE_HEADERS,
        });
    }

    const db = locals.runtime?.env?.BLOG_DB;
    if (!db) {
        return new Response(JSON.stringify({ error: 'Database unavailable' }), {
            status: 503,
            headers: NO_STORE_HEADERS,
        });
    }

    try {
        let body: { type?: string };
        try {
            body = (await request.json()) as { type?: string };
        } catch {
            return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
                status: 400,
                headers: NO_STORE_HEADERS,
            });
        }

        const { type } = body;
        if (type !== 'view' && type !== 'like') {
            return new Response(JSON.stringify({ error: 'Invalid type' }), {
                status: 400,
                headers: NO_STORE_HEADERS,
            });
        }

        const ipHash = await getClientIdentityHash(request, 'post-stats');
        let result =
            type === 'view'
                ? await incrementView(db, slug, ipHash)
                : await toggleLike(db, slug, ipHash);

        // If not yet in D1, verify whether it is a valid published static Markdown post and sync once.
        if (!result.found) {
            const staticEntry = await getEntry('blog', slug);
            if (!staticEntry || staticEntry.data.draft) {
                return new Response(JSON.stringify({ error: 'Post not found' }), {
                    status: 404,
                    headers: NO_STORE_HEADERS,
                });
            }

            await syncPost(db, {
                slug,
                title: staticEntry.data.title,
                description: staticEntry.data.description,
                pubDate: staticEntry.data.pubDate,
                lastModified: staticEntry.data.lastModified,
                author: staticEntry.data.author,
                cover: staticEntry.data.cover,
                tags: staticEntry.data.tags,
                draft: staticEntry.data.draft ?? false,
            });

            result =
                type === 'view'
                    ? await incrementView(db, slug, ipHash)
                    : await toggleLike(db, slug, ipHash);
        }

        return new Response(
            JSON.stringify({
                views: result.views,
                likes: result.likes,
                userHasLiked: result.userHasLiked,
            }),
            { status: 200, headers: NO_STORE_HEADERS },
        );
    } catch (error) {
        console.error('Error updating stats:', error);
        return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
            status: 500,
            headers: NO_STORE_HEADERS,
        });
    }
};
