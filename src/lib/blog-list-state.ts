import type { CatalogOptions, CatalogPage } from './public-posts';

export const BLOG_LIST_STATE_KEY = 'erpanomer:blog-list-state:v2';
export const BLOG_LIST_STATE_TTL_MS = 30 * 60 * 1000;

export interface BlogListState {
    url: string;
    page: CatalogPage;
    options: CatalogOptions;
    scrollY: number;
    clickedSlug: string;
    clickedViewportTop: number;
    savedAt: number;
    fromBlogList: boolean;
    restoreOnLoad: boolean;
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function normalizePathname(pathname: string): string {
    if (!pathname) return '/';
    const trimmed = pathname.replace(/\/+$/, '');
    return trimmed || '/';
}

export function isBlogPath(pathname: string): boolean {
    const normalized = normalizePathname(pathname);
    return normalized === '/blog' || normalized.startsWith('/blog/');
}

export function saveBlogListState(storage: StorageLike | null | undefined, state: BlogListState): void {
    if (!storage) return;
    try {
        storage.setItem(BLOG_LIST_STATE_KEY, JSON.stringify(state));
    } catch {
        // Storage may be unavailable or full (e.g., private browsing quota)
    }
}

export function clearBlogListState(storage: StorageLike | null | undefined): void {
    if (!storage) return;
    try {
        storage.removeItem(BLOG_LIST_STATE_KEY);
    } catch {
        // Ignore storage errors
    }
}

export function readBlogListState(
    storage: StorageLike | null | undefined,
    now = Date.now(),
): BlogListState | null {
    if (!storage) return null;
    try {
        const raw = storage.getItem(BLOG_LIST_STATE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<BlogListState> | null;
        if (
            !parsed ||
            typeof parsed.url !== 'string' ||
            typeof parsed.savedAt !== 'number' ||
            !Number.isFinite(parsed.savedAt) ||
            now - parsed.savedAt > BLOG_LIST_STATE_TTL_MS ||
            parsed.savedAt > now + 60_000 ||
            parsed.fromBlogList !== true ||
            !parsed.page ||
            !Array.isArray(parsed.page.items) ||
            !parsed.options
        ) {
            return null;
        }
        return {
            url: parsed.url,
            page: parsed.page,
            options: parsed.options,
            scrollY: typeof parsed.scrollY === 'number' && Number.isFinite(parsed.scrollY) ? parsed.scrollY : 0,
            clickedSlug: typeof parsed.clickedSlug === 'string' ? parsed.clickedSlug : '',
            clickedViewportTop:
                typeof parsed.clickedViewportTop === 'number' && Number.isFinite(parsed.clickedViewportTop)
                    ? parsed.clickedViewportTop
                    : 120,
            savedAt: parsed.savedAt,
            fromBlogList: true,
            restoreOnLoad: parsed.restoreOnLoad === true,
        };
    } catch {
        return null;
    }
}

export function markBlogListRestoreOnLoad(
    storage: StorageLike | null | undefined,
    now = Date.now(),
): BlogListState | null {
    const state = readBlogListState(storage, now);
    if (!state) return null;
    const updated: BlogListState = { ...state, restoreOnLoad: true };
    saveBlogListState(storage, updated);
    return updated;
}

export function shouldRestoreBlogListState(
    state: BlogListState | null,
    params: { currentUrl: string; navType?: string; now?: number },
): boolean {
    if (!state) return false;
    const now = params.now ?? Date.now();
    if (now - state.savedAt > BLOG_LIST_STATE_TTL_MS) return false;
    if (state.fromBlogList !== true) return false;
    if (!Array.isArray(state.page?.items) || state.page.items.length === 0) return false;
    if (state.url !== params.currentUrl) return false;
    return state.restoreOnLoad === true || params.navType === 'back_forward';
}
