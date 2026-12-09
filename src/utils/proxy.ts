import type { ProxyTarget } from '@/config/proxyConfig';
import { PROXY_CONFIG, getCacheRule } from '@/config/proxyConfig';

export interface ProxyResponse {
    response: Response;
    error?: never;
}

export interface ProxyError {
    response?: never;
    error: string;
    statusCode: number;
}

export type ProxyResult = ProxyResponse | ProxyError;

interface RateLimitEntry {
    count: number;
    resetTime: number;
}

export interface ProxyOptions {
    ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
    cache?: Pick<Cache, 'match' | 'put'> | null;
    rateLimitPerMinute?: number;
}

const ERROR_MESSAGES = {
    METHOD_NOT_ALLOWED: 'Only GET requests are allowed',
    URI_TOO_LONG: 'Request URI too long',
    RATE_LIMITED: 'Too many requests, please try again later',
    TIMEOUT: 'Request timeout',
    NETWORK_ERROR: 'Network error',
    PROXY_ERROR: 'Proxy error',
    INVALID_TARGET: 'Invalid proxy target',
};

const ALLOWED_REQUEST_HEADERS = [
    'accept',
    'accept-language',
    'if-none-match',
    'if-modified-since',
    'range',
    'user-agent',
];

const MAX_RATE_LIMIT_ENTRIES = 2000;
const RATE_WINDOW_MS = 60_000;
const rateLimitStore = new Map<string, RateLimitEntry>();

export function resetProxyRateLimitStore() {
    rateLimitStore.clear();
}

function checkRateLimit(
    clientIP: string,
    limit: number = PROXY_CONFIG.rateLimitPerMinute,
): { allowed: boolean; retryAfter?: number } {
    const now = Date.now();

    if (rateLimitStore.size >= MAX_RATE_LIMIT_ENTRIES) {
        for (const [key, entry] of rateLimitStore) {
            if (now >= entry.resetTime) {
                rateLimitStore.delete(key);
            }
        }
        // Evict oldest entry if still at capacity
        if (rateLimitStore.size >= MAX_RATE_LIMIT_ENTRIES) {
            const firstKey = rateLimitStore.keys().next().value;
            if (firstKey !== undefined) rateLimitStore.delete(firstKey);
        }
    }

    const current = rateLimitStore.get(clientIP);
    if (!current || now >= current.resetTime) {
        rateLimitStore.set(clientIP, { count: 1, resetTime: now + RATE_WINDOW_MS });
        return { allowed: true };
    }

    if (current.count >= limit) {
        const retryAfter = Math.max(1, Math.ceil((current.resetTime - now) / 1000));
        return { allowed: false, retryAfter };
    }

    current.count += 1;
    return { allowed: true };
}

function getClientIP(request: Request): string {
    const cfIP = request.headers.get('CF-Connecting-IP')?.trim();
    if (cfIP) return cfIP;

    const xForwardedFor = request.headers.get('X-Forwarded-For');
    if (xForwardedFor) {
        const first = xForwardedFor.split(',')[0]?.trim();
        if (first) return first;
    }

    return 'unknown';
}

function getFileExtension(url: string): string {
    const pathname = new URL(url).pathname;
    const lastDot = pathname.lastIndexOf('.');
    if (lastDot === -1) return '';
    return pathname.slice(lastDot + 1).toLowerCase();
}

function buildCacheControlHeaders(extension: string, contentType: string): {
    header: string;
    maxAge: number;
} {
    const rule = getCacheRule(extension, contentType);

    if (rule) {
        const parts = [`public, max-age=${rule.maxAge}`];
        if (rule.immutable) {
            parts.push('immutable');
        }
        return { header: parts.join(', '), maxAge: rule.maxAge };
    }

    return { header: 'public, max-age=0, must-revalidate', maxAge: 0 };
}

async function fetchWithTimeout(url: string, options: RequestInit, timeout: number): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
        const response = await fetch(url, {
            ...options,
            signal: controller.signal,
        });
        clearTimeout(timeoutId);
        return response;
    } catch (e) {
        clearTimeout(timeoutId);
        if (e instanceof Error && e.name === 'AbortError') {
            throw new Error(ERROR_MESSAGES.TIMEOUT);
        }
        throw e;
    }
}

export async function proxyRequest(
    request: Request,
    target: ProxyTarget,
    subPath: string,
    options: ProxyOptions = {},
): Promise<ProxyResult> {
    try {
        if (request.method !== 'GET') {
            return {
                error: ERROR_MESSAGES.METHOD_NOT_ALLOWED,
                statusCode: 405,
            };
        }

        // Prevent SSRF / protocol-relative origin escapes such as "//evil.com" or "https://evil.com"
        const rawTrimmed = subPath.trim();
        if (/^\/\//.test(rawTrimmed) || /^[a-z][a-z0-9+.-]*:/i.test(rawTrimmed) || rawTrimmed.includes('\\')) {
            return {
                error: ERROR_MESSAGES.INVALID_TARGET,
                statusCode: 400,
            };
        }

        const expectedOrigin = new URL(target.origin).origin;
        const url = new URL(request.url);
        const normalizedSubPath = '/' + rawTrimmed.replace(/^\/+/, '');
        const targetUrl = new URL(normalizedSubPath + url.search, expectedOrigin);

        if (targetUrl.origin !== expectedOrigin) {
            return {
                error: ERROR_MESSAGES.INVALID_TARGET,
                statusCode: 400,
            };
        }

        if (targetUrl.href.length > PROXY_CONFIG.maxUrlLength) {
            return {
                error: ERROR_MESSAGES.URI_TOO_LONG,
                statusCode: 414,
            };
        }

        // Edge Cache API lookup (serves cached static assets without upstream fetch or rate-limit cost)
        const edgeCache =
            options.cache !== undefined
                ? options.cache
                : typeof caches !== 'undefined' && 'default' in caches
                  ? (caches as unknown as { default: Cache }).default
                  : null;
        const cacheKey = new Request(targetUrl.href, { method: 'GET' });

        if (edgeCache) {
            try {
                const cached = await edgeCache.match(cacheKey);
                if (cached) {
                    // Workers Cache API responses have immutable headers; wrap in a new Response
                    // with cloned Headers so Astro's middleware/render pipeline can safely mutate them.
                    return {
                        response: new Response(cached.body, {
                            status: cached.status,
                            statusText: cached.statusText,
                            headers: new Headers(cached.headers),
                        }),
                    };
                }
            } catch {
                // Fall through to upstream fetch on cache read error
            }
        }

        // Zero-KV in-isolate rate limiting for upstream cache misses
        const clientIP = getClientIP(request);
        const rateLimitResult = checkRateLimit(clientIP, options.rateLimitPerMinute);
        if (!rateLimitResult.allowed) {
            return {
                error: ERROR_MESSAGES.RATE_LIMITED,
                statusCode: 429,
            };
        }

        // Whitelist forwarded headers: never leak Cookie, Authorization, Host, or CF-* headers
        const headers = new Headers();
        for (const headerName of ALLOWED_REQUEST_HEADERS) {
            const value = request.headers.get(headerName);
            if (value) {
                headers.set(headerName, value);
            }
        }

        const resp = await fetchWithTimeout(
            targetUrl.toString(),
            {
                method: 'GET',
                headers,
                redirect: 'manual',
            },
            PROXY_CONFIG.timeout,
        );

        const newHeaders = new Headers(resp.headers);
        newHeaders.delete('Content-Encoding');
        newHeaders.delete('Content-Length');
        newHeaders.delete('Set-Cookie');
        newHeaders.delete('X-Powered-By');

        const contentType = resp.headers.get('content-type') || '';
        const extension = getFileExtension(targetUrl.href);
        const { header: cacheControl, maxAge } = buildCacheControlHeaders(extension, contentType);
        newHeaders.set('Cache-Control', cacheControl);
        newHeaders.set('X-Proxy-By', 'Astro-SSR');

        const proxyResponse = new Response(resp.body, {
            status: resp.status,
            headers: newHeaders,
        });

        if (edgeCache && resp.status === 200 && maxAge > 0) {
            const cachePut = edgeCache.put(cacheKey, proxyResponse.clone()).catch(() => {});
            if (typeof options.ctx?.waitUntil === 'function') {
                options.ctx.waitUntil(cachePut);
            }
        }

        return { response: proxyResponse };
    } catch (e) {
        console.error('Proxy error:', e);

        if (e instanceof Error) {
            if (e.message === ERROR_MESSAGES.TIMEOUT) {
                return {
                    error: ERROR_MESSAGES.TIMEOUT,
                    statusCode: 504,
                };
            }

            if (e.message.includes('fetch failed') || e.message.includes('network')) {
                return {
                    error: ERROR_MESSAGES.NETWORK_ERROR,
                    statusCode: 502,
                };
            }
        }

        return {
            error: ERROR_MESSAGES.PROXY_ERROR,
            statusCode: 502,
        };
    }
}
