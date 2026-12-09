import type { APIRoute } from 'astro';
import { requireAdmin } from '@/lib/admin-auth';
import { unpublishAdminPost } from '@/lib/posts';
import { invalidateCatalogCache } from '@/lib/blog-catalog';

const JSON_HEADERS = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
};

/**
 * POST /api/admin/posts/[slug]/unpublish — Unpublish a post (set to draft)
 */
export const POST: APIRoute = async ({ request, locals, params, url }) => {
    const env = locals.runtime?.env;

    const authError = await requireAdmin(request, env);
    if (authError) return authError;

    try {
        const db = env.BLOG_DB;
        const slug = params.slug;

        if (!slug) {
            return new Response(
                JSON.stringify({ success: false, message: 'slug is required' }),
                { status: 400, headers: JSON_HEADERS },
            );
        }

        const post = await unpublishAdminPost(db, slug);
        await invalidateCatalogCache(url);

        return new Response(
            JSON.stringify({
                success: true,
                data: {
                    slug: post.slug,
                    draft: post.draft,
                },
            }),
            { status: 200, headers: JSON_HEADERS },
        );
    } catch (err: any) {
        if (err.message === 'Post not found') {
            return new Response(
                JSON.stringify({ success: false, message: 'Post not found' }),
                { status: 404, headers: JSON_HEADERS },
            );
        }
        console.error('POST /api/admin/posts/[slug]/unpublish error:', err);
        return new Response(
            JSON.stringify({ success: false, message: 'Internal Server Error' }),
            { status: 500, headers: JSON_HEADERS },
        );
    }
};
