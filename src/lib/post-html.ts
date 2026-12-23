import { marked } from 'marked';

export interface ExtractedHeading {
    depth: number;
    slug: string;
    text: string;
}

/**
 * Renders D1 post content verbatim without HTML sanitization.
 * Uses htmlContent directly when present, or compiles Markdown content via marked as fallback.
 */
export function renderPostHtml(
    htmlContent?: string | null,
    markdownContent?: string | null,
): string {
    if (htmlContent && htmlContent.trim()) {
        return htmlContent;
    }
    if (markdownContent && markdownContent.trim()) {
        return marked.parse(markdownContent, {
            gfm: true,
            breaks: false,
            async: false,
        }) as string;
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
