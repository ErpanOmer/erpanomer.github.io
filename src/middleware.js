/**
 * Lightweight security & scanner-blocking middleware:
 * - No blocking KV reads/writes and no Set-Cookie on HTML responses (enables CDN edge caching).
 * - Blocks known vulnerability scanners while allowing legitimate CLI/RSS/AI/Admin clients.
 * - Attaches baseline security response headers.
 */
const BLOCKED_SCANNER_KEYWORDS = [
    "sqlmap",
    "nikto",
    "nmap",
    "masscan",
    "zgrab",
    "acunetix",
    "nessus",
    "openvas",
    "dirbuster",
    "gobuster",
    "wpscan",
    "whatweb",
    "nuclei",
    "jaeles",
    "httprobe",
    "feroxbuster",
    "ffuf",
    "arachni",
];

const HTML_CSP = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://giscus.app https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline' https://giscus.app",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "connect-src 'self' https: http:",
    "frame-src https://giscus.app",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'self'",
].join("; ");

function isBlockedScanner(userAgent) {
    if (!userAgent) return false;
    const ua = userAgent.toLowerCase();
    return BLOCKED_SCANNER_KEYWORDS.some((keyword) => ua.includes(keyword));
}

async function securityMiddleware(context, next) {
    if (context.isPrerendered) {
        return next();
    }

    const { request } = context;
    const userAgent = request.headers.get("user-agent") || "";

    if (isBlockedScanner(userAgent)) {
        return new Response("Not Found", {
            status: 404,
            headers: {
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        });
    }

    const response = await next();
    const url = new URL(request.url);
    const headers = new Headers(response.headers);

    if (!headers.has("X-Content-Type-Options")) {
        headers.set("X-Content-Type-Options", "nosniff");
    }
    if (!headers.has("Referrer-Policy")) {
        headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    }
    if (!headers.has("Permissions-Policy")) {
        headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    }
    if (url.protocol === "https:" && !headers.has("Strict-Transport-Security")) {
        headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }

    const contentType = headers.get("content-type") || "";
    const isProxied = headers.has("X-Proxy-By");
    if (contentType.includes("text/html") && !isProxied) {
        if (!headers.has("X-Frame-Options")) {
            headers.set("X-Frame-Options", "SAMEORIGIN");
        }
        if (!headers.has("Content-Security-Policy")) {
            headers.set("Content-Security-Policy", HTML_CSP);
        }
    }

    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

export const onRequest = securityMiddleware;
