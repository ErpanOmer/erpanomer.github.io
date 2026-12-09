/**
 * Admin API authentication utility.
 * Validates Bearer token from Authorization header against WEBSITE_ADMIN_TOKEN secret.
 * Uses constant-time SHA-256 comparison to prevent timing side-channels.
 */

const DEV_TOKEN = 'dev-website-admin-token';

const JSON_NO_STORE_HEADERS = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
};

export interface AdminAuthEnv {
    WEBSITE_ADMIN_TOKEN?: string | { get?: () => Promise<string | null | undefined> } | null;
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
    const encoder = new TextEncoder();
    const [hashA, hashB] = await Promise.all([
        crypto.subtle.digest('SHA-256', encoder.encode(a)),
        crypto.subtle.digest('SHA-256', encoder.encode(b)),
    ]);
    const bytesA = new Uint8Array(hashA);
    const bytesB = new Uint8Array(hashB);
    let diff = 0;
    for (let i = 0; i < bytesA.length; i++) {
        diff |= bytesA[i] ^ bytesB[i];
    }
    return diff === 0;
}

function isLocalhost(request: Request): boolean {
    try {
        const host = new URL(request.url).hostname;
        return host === 'localhost' || host === '127.0.0.1' || host === '::1';
    } catch {
        return false;
    }
}

async function resolveConfiguredToken(env: AdminAuthEnv | undefined): Promise<string | null> {
    const binding = env?.WEBSITE_ADMIN_TOKEN;
    if (!binding) return null;

    if (typeof binding === 'string') {
        const trimmed = binding.trim();
        return trimmed || null;
    }

    if (typeof binding.get === 'function') {
        try {
            const value = await binding.get();
            const trimmed = typeof value === 'string' ? value.trim() : '';
            return trimmed || null;
        } catch (error) {
            console.warn('Failed to resolve WEBSITE_ADMIN_TOKEN secret:', error);
            return null;
        }
    }

    return null;
}

/**
 * Validates admin authentication.
 * Returns a Response (401/503) if auth fails, or null if auth succeeds.
 */
export async function requireAdmin(
    request: Request,
    env: AdminAuthEnv | undefined,
): Promise<Response | null> {
    const authHeader = request.headers.get('Authorization');

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return new Response(
            JSON.stringify({ success: false, message: 'Unauthorized' }),
            { status: 401, headers: JSON_NO_STORE_HEADERS },
        );
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
        return new Response(
            JSON.stringify({ success: false, message: 'Unauthorized' }),
            { status: 401, headers: JSON_NO_STORE_HEADERS },
        );
    }

    const isDevEnv = typeof import.meta !== 'undefined' && Boolean(import.meta.env?.DEV);
    const configuredToken = await resolveConfiguredToken(env);

    // When a real secret is configured, ONLY match against it (never accept DEV_TOKEN).
    if (configuredToken) {
        if (await constantTimeEqual(token, configuredToken)) {
            return null;
        }
        return new Response(
            JSON.stringify({ success: false, message: 'Unauthorized' }),
            { status: 401, headers: JSON_NO_STORE_HEADERS },
        );
    }

    // Fallback to DEV_TOKEN strictly when no secret is configured AND running locally.
    if (isDevEnv || isLocalhost(request)) {
        if (await constantTimeEqual(token, DEV_TOKEN)) {
            return null;
        }
        return new Response(
            JSON.stringify({ success: false, message: 'Unauthorized' }),
            { status: 401, headers: JSON_NO_STORE_HEADERS },
        );
    }

    // Fail closed in non-local production if secret binding is unavailable.
    return new Response(
        JSON.stringify({ success: false, message: 'Admin authentication is not configured' }),
        { status: 503, headers: JSON_NO_STORE_HEADERS },
    );
}
