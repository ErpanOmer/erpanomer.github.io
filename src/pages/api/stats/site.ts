import type { APIRoute } from 'astro';
import { catalogCacheContext } from '@/lib/blog-catalog';
import {
    getClientIdentityHash,
    getSiteViewCount,
    isSameOriginRequest,
    recordSiteVisit,
} from '@/lib/site-stats';

export const GET: APIRoute = async ({ url, locals }) => {
    const db = locals.runtime?.env?.BLOG_DB;
    const views = await getSiteViewCount(db, catalogCacheContext(url));

    return Response.json(
        { views },
        {
            status: 200,
            headers: {
                'Cache-Control': views !== null ? 'public, max-age=0, s-maxage=60' : 'no-store',
                'X-Content-Type-Options': 'nosniff',
            },
        },
    );
};

export const POST: APIRoute = async ({ request, url, locals }) => {
    if (!isSameOriginRequest(request)) {
        return Response.json(
            { error: 'Forbidden' },
            { status: 403, headers: { 'Cache-Control': 'no-store' } },
        );
    }

    const db = locals.runtime?.env?.BLOG_DB;
    if (!db) {
        return Response.json(
            { views: null, incremented: false },
            { status: 503, headers: { 'Cache-Control': 'no-store' } },
        );
    }

    try {
        const ipHash = await getClientIdentityHash(request, 'site-visit');
        const result = await recordSiteVisit(db, ipHash, catalogCacheContext(url));

        return Response.json(result, {
            status: 200,
            headers: {
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    } catch (error) {
        console.error('Error recording site visit:', error);
        return Response.json(
            { views: null, incremented: false },
            { status: 500, headers: { 'Cache-Control': 'no-store' } },
        );
    }
};
