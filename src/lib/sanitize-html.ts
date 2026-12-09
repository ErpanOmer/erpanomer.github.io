import { marked } from 'marked';

export interface ExtractedHeading {
    depth: number;
    slug: string;
    text: string;
}

const BLOCK_STRIP_TAGS = [
    'script',
    'style',
    'iframe',
    'object',
    'embed',
    'applet',
    'form',
    'input',
    'button',
    'textarea',
    'select',
    'option',
    'meta',
    'link',
    'base',
    'svg',
    'math',
];

const BLOCK_STRIP_RE = new RegExp(
    `<(${BLOCK_STRIP_TAGS.join('|')})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>|<(${BLOCK_STRIP_TAGS.join('|')})\\b[^>]*\\/?>`,
    'gi',
);

const DANGEROUS_PROTOCOL_RE = /^\s*(?:javascript|vbscript|data\s*:\s*(?:text\/html|image\/svg\+xml|application\/))/i;

function decodeNumericAndNamedEntities(value: string): string {
    return value
        .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
            const code = Number.parseInt(hex, 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : '';
        })
        .replace(/&#(\d+);?/g, (_, dec) => {
            const code = Number.parseInt(dec, 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : '';
        })
        .replace(/&colon;/gi, ':')
        .replace(/&tab;/gi, '')
        .replace(/&newline;/gi, '');
}

function isUnsafeUrl(raw: string): boolean {
    const decoded = decodeNumericAndNamedEntities(raw).replace(/[\u0000-\u001F\u007F\s]+/g, '');
    return DANGEROUS_PROTOCOL_RE.test(decoded);
}

/**
 * Sanitizes HTML stored in D1 or rendered from Markdown before injecting with set:html.
 * Strips executable/embed tags, inline event handlers, and dangerous URL schemes.
 */
export function sanitizeHtml(input: string): string {
    if (!input) return '';

    let clean = input.replace(BLOCK_STRIP_RE, '');

    // Remove HTML comments that could hide conditional payloads
    clean = clean.replace(/<!--[\s\S]*?-->/g, '');

    // Sanitize attributes on remaining tags
    clean = clean.replace(/<([a-z][a-z0-9-]*)(\s[^>]*)?>/gi, (full, rawTag: string, rawAttrs?: string) => {
        if (!rawAttrs) return full;
        const tag = rawTag.toLowerCase();
        const attrs: string[] = [];
        let hasTargetBlank = false;
        let hasRel = false;

        const attrRegex = /([^\s=/>"'`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
        let match: RegExpExecArray | null;
        while ((match = attrRegex.exec(rawAttrs)) !== null) {
            const attrName = match[1].toLowerCase();
            const attrValue = match[2] ?? match[3] ?? match[4] ?? '';

            // Strip all event handlers (onclick, onerror, onload, etc.) and srcdoc
            if (attrName.startsWith('on') || attrName === 'srcdoc' || attrName === 'style') {
                continue;
            }

            if (
                attrName === 'href' ||
                attrName === 'src' ||
                attrName === 'xlink:href' ||
                attrName === 'action' ||
                attrName === 'formaction'
            ) {
                if (isUnsafeUrl(attrValue)) {
                    continue;
                }
            }

            if (tag === 'a' && attrName === 'target' && attrValue.toLowerCase() === '_blank') {
                hasTargetBlank = true;
            }
            if (tag === 'a' && attrName === 'rel') {
                hasRel = true;
                const tokens = new Set(attrValue.split(/\s+/).filter(Boolean));
                if (hasTargetBlank) {
                    tokens.add('noopener');
                    tokens.add('noreferrer');
                }
                attrs.push(`rel="${Array.from(tokens).join(' ')}"`);
                continue;
            }

            if (match[2] !== undefined || match[3] !== undefined || match[4] !== undefined) {
                const escaped = attrValue.replace(/"/g, '&quot;');
                attrs.push(`${attrName}="${escaped}"`);
            } else {
                attrs.push(attrName);
            }
        }

        if (tag === 'a' && hasTargetBlank && !hasRel) {
            attrs.push('rel="noopener noreferrer"');
        }

        const selfClosing = /\/\s*>$/.test(full);
        const attrString = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
        return `<${rawTag}${attrString}${selfClosing ? ' /' : ''}>`;
    });

    return clean;
}

/**
 * Renders D1 post content into sanitized HTML.
 * Uses htmlContent when present, or compiles Markdown content via marked as fallback.
 */
export function renderAndSanitizePostHtml(
    htmlContent?: string | null,
    markdownContent?: string | null,
): string {
    if (htmlContent && htmlContent.trim()) {
        return sanitizeHtml(htmlContent);
    }
    if (markdownContent && markdownContent.trim()) {
        const rendered = marked.parse(markdownContent, {
            gfm: true,
            breaks: false,
            async: false,
        }) as string;
        return sanitizeHtml(rendered);
    }
    return '';
}

function slugifyHeading(text: string, index: number): string {
    const normalized = text
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');

    return normalized || `heading-${index}`;
}

/**
 * Extracts h1-h6 headings for TOC and injects deterministic, Unicode-safe IDs when missing.
 */
export function extractHeadingsAndInjectIds(html: string): {
    html: string;
    headings: ExtractedHeading[];
} {
    const headings: ExtractedHeading[] = [];
    const usedSlugs = new Map<string, number>();
    let headingIndex = 0;

    const headingRegex = /<h([1-6])([^>]*)>([\s\S]*?)<\/h\1>/gi;
    const processedHtml = html.replace(
        headingRegex,
        (match, level: string, attrs: string, innerHtml: string) => {
            headingIndex += 1;
            const idMatch = attrs.match(/\bid\s*=\s*"([^"]+)"/i) || attrs.match(/\bid\s*=\s*'([^']+)'/i);
            const cleanText = innerHtml.replace(/<[^>]*>/g, '').trim();

            let baseSlug = idMatch ? idMatch[1].trim() : slugifyHeading(cleanText, headingIndex);
            const seenCount = usedSlugs.get(baseSlug) ?? 0;
            usedSlugs.set(baseSlug, seenCount + 1);
            const uniqueSlug = seenCount === 0 ? baseSlug : `${baseSlug}-${seenCount + 1}`;

            headings.push({
                depth: Number.parseInt(level, 10),
                slug: uniqueSlug,
                text: cleanText,
            });

            if (idMatch && seenCount === 0) {
                return match;
            }

            const attrsWithoutId = attrs.replace(/\s*\bid\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
            const safeId = uniqueSlug.replace(/"/g, '&quot;');
            return `<h${level} id="${safeId}"${attrsWithoutId}>${innerHtml}</h${level}>`;
        },
    );

    return { html: processedHtml, headings };
}
