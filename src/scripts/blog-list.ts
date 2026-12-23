import { renderPostCard, escapeHtml } from '../lib/post-card';
import { TOP_TAG_LIMIT, formatCatalogStat } from '../lib/catalog-presentation';
import {
    clearBlogListState,
    readBlogListState,
    saveBlogListState,
    shouldRestoreBlogListState,
    type BlogListState,
} from '../lib/blog-list-state';
import type { CatalogPage, CatalogOptions } from '../lib/public-posts';

const initialElement = document.getElementById('catalog-initial');
if (initialElement) initCatalog();

function initCatalog() {
    const initial = JSON.parse(initialElement!.textContent || '{}');
    let page: CatalogPage = initial.page;
    let options: CatalogOptions = initial.options;
    const list = document.getElementById('post-list')!;
    const input = document.getElementById('post-search') as HTMLInputElement;
    const sort = document.getElementById('post-sort') as HTMLSelectElement;
    const selectedTag = document.getElementById('selected-tag') as HTMLInputElement;
    const more = document.getElementById('load-more') as HTMLAnchorElement;
    const status = document.getElementById('load-status')!;
    const error = document.getElementById('catalog-error')!;
    const tags = document.getElementById('tag-list')!;
    const empty = document.getElementById('catalog-empty')!;
    let pending: AbortController | null = null;
    let debounce: ReturnType<typeof setTimeout>;
    let failed = Boolean(initial.error);
    let generation = 0;
    let typing = false;

    const currentUrl = () => location.pathname + location.search;
    const queryUrl = () => {
        const params = new URLSearchParams();
        if (options.q) params.set('q', options.q);
        if (options.tag) params.set('tag', options.tag);
        if (options.sort !== 'latest') params.set('sort', options.sort);
        return `/blog${params.size ? `?${params}` : ''}`;
    };

    const update = (render = true) => {
        if (render) list.innerHTML = page.items.map((post, index) => renderPostCard(post, true, index < 3)).join('');
        const params = new URLSearchParams({ q: options.q, tag: options.tag, sort: options.sort });
        if (page.nextCursor) params.set('cursor', page.nextCursor);
        more.href = `/blog?${params}`;
        more.hidden = !page.hasMore;
        more.textContent = failed ? '重试加载' : '加载更多文章';
        more.removeAttribute('aria-disabled');
        empty.hidden = page.items.length > 0 || failed;
        document.getElementById('catalog-notice')!.hidden = page.source !== 'static';
        document.getElementById('reset-filters')!.hidden = !options.q && !options.tag && options.sort === 'latest';
        input.value = options.q;
        sort.value = options.sort;
        selectedTag.value = options.tag;
        if (page.meta) {
            document.getElementById('result-count')!.textContent = `${options.tag ? `${options.tag} · ` : ''}${page.meta.matchingTotal} 篇文章`;
            for (const key of ['total', 'views', 'likes', 'tagCount'] as const) {
                const value = page.meta[key];
                const stat = document.querySelector<HTMLElement>(`[data-stat="${key}"]`)!;
                stat.textContent = formatCatalogStat(value);
                stat.title = value === null ? '数据暂不可用' : value.toLocaleString('zh-CN');
                stat.setAttribute('aria-label', stat.title);
            }
            tags.innerHTML =
                `<a href="/blog" class="catalog-tag${!options.tag ? ' active' : ''}" data-tag="">全部文章 <span>${page.meta.total}</span></a>` +
                page.meta.tags
                    .slice(0, TOP_TAG_LIMIT)
                    .map(
                        (tag) =>
                            `<a href="/blog?tag=${encodeURIComponent(tag.name)}" rel="nofollow" class="catalog-tag${options.tag === tag.name ? ' active' : ''}" data-tag="${escapeHtml(tag.name)}"${options.tag === tag.name ? ' aria-current="true"' : ''}>${escapeHtml(tag.name)}<span>${tag.count}</span></a>`,
                    )
                    .join('');
        }
        status.textContent = !page.hasMore && page.items.length ? '已经读到这里的全部文章了。' : '';
    };

    const showError = (message: string) => {
        failed = true;
        error.textContent = message;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'text-action';
        retry.textContent = '重试';
        retry.addEventListener('click', () => {
            void load(page.items.length === 0);
        });
        const restart = document.createElement('a');
        restart.href = queryUrl();
        restart.textContent = '重新加载列表';
        error.append(' ', retry, ' · ', restart);
        error.hidden = false;
    };

    async function load(reset: boolean) {
        if (pending || (!reset && !page.hasMore)) return;
        const requestGeneration = generation;
        const controller = new AbortController();
        pending = controller;
        list.setAttribute('aria-busy', 'true');
        more.setAttribute('aria-disabled', 'true');
        status.textContent = reset ? '正在查找文章…' : '正在加载更多文章…';
        error.hidden = true;
        const params = new URLSearchParams({
            q: options.q,
            tag: options.tag,
            sort: options.sort,
            includeMeta: reset ? '1' : '0',
        });
        if (!reset && page.nextCursor) params.set('cursor', page.nextCursor);
        try {
            const response = await fetch(`/api/blog/posts?${params}`, { signal: controller.signal });
            const result = await response.json();
            if (!response.ok) throw new Error(result.message || '文章暂时加载失败，请稍后重试。');
            if (requestGeneration !== generation) return;
            const incoming = result as CatalogPage;
            const slugs = new Set(reset ? [] : page.items.map((post) => post.slug));
            const additions = incoming.items.filter((post) => !slugs.has(post.slug));
            page = {
                ...incoming,
                meta: incoming.meta || page.meta,
                items: reset ? incoming.items : [...page.items, ...additions],
            };
            failed = false;
            if (reset) list.innerHTML = page.items.map((post) => renderPostCard(post)).join('');
            else list.insertAdjacentHTML('beforeend', additions.map((post) => renderPostCard(post)).join(''));
            update(false);
        } catch (err) {
            if (controller.signal.aborted || requestGeneration !== generation) return;
            showError(
                err instanceof TypeError || err instanceof SyntaxError
                    ? '网络连接暂时不可用，请重试。'
                    : err instanceof Error
                      ? err.message
                      : '加载失败，请重试。',
            );
            more.textContent = '重试加载';
            status.textContent = '';
        } finally {
            if (pending === controller) {
                pending = null;
                list.setAttribute('aria-busy', 'false');
                more.removeAttribute('aria-disabled');
            }
        }
    }

    function changeFilters(push = true) {
        clearTimeout(debounce);
        typing = false;
        pending?.abort();
        pending = null;
        generation++;
        options = {
            q: input.value.trim(),
            tag: selectedTag.value,
            sort: sort.value as CatalogOptions['sort'],
            includeMeta: true,
        };
        page = { items: [], nextCursor: null, hasMore: false, source: page.source };
        failed = false;
        error.hidden = true;
        empty.hidden = true;
        more.hidden = true;
        list.innerHTML = '';
        document.getElementById('result-count')!.textContent = '正在查找文章…';
        if (push) history.pushState(null, '', queryUrl());
        void load(true);
    }

    const findCardBySlug = (slug: string): HTMLElement | null => {
        if (!slug) return null;
        const escaped =
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                ? CSS.escape(slug)
                : slug.replace(/["\\]/g, '\\$&');
        return list.querySelector<HTMLElement>(`article.post-row[data-post-slug="${escaped}"]`);
    };

    const computeRestoreScrollY = (state: BlogListState): number => {
        const card = findCardBySlug(state.clickedSlug);
        if (card) {
            const clampedTop = Math.min(Math.max(state.clickedViewportTop, 80), Math.max(80, window.innerHeight - 120));
            const docTop = card.getBoundingClientRect().top + window.scrollY;
            return Math.max(0, Math.round(docTop - clampedTop));
        }
        return Math.max(0, Math.round(state.scrollY));
    };

    const highlightRestoredCard = (slug: string) => {
        const card = findCardBySlug(slug);
        if (!card) return;
        card.classList.remove('is-restored-card');
        void card.offsetWidth;
        card.classList.add('is-restored-card');
        window.setTimeout(() => {
            card.classList.remove('is-restored-card');
        }, 1800);
    };

    const instantScrollTo = (top: number) => {
        const html = document.documentElement;
        const prevBehavior = html.style.scrollBehavior;
        html.style.scrollBehavior = 'auto';
        window.scrollTo({ top, left: 0, behavior: 'instant' as ScrollBehavior });
        html.style.scrollBehavior = prevBehavior;
    };

    let observer: IntersectionObserver | null = null;
    const startInfiniteScroll = () => {
        if (observer || !('IntersectionObserver' in window)) return;
        observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting) && !failed && !pending && !typing && page.hasMore) {
                    void load(false);
                }
            },
            { rootMargin: '300px' },
        );
        observer.observe(document.getElementById('load-sentinel')!);
    };

    document.getElementById('catalog-form')!.addEventListener('submit', (event) => {
        event.preventDefault();
        changeFilters();
    });
    input.addEventListener('input', () => {
        clearTimeout(debounce);
        typing = true;
        pending?.abort();
        pending = null;
        generation++;
        debounce = setTimeout(() => changeFilters(), 300);
    });
    sort.addEventListener('change', () => changeFilters());

    const tagClick = (event: MouseEvent) => {
        const anchor = (event.target as Element).closest<HTMLAnchorElement>('a');
        if (!anchor || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
        const url = new URL(anchor.href);
        if (url.origin !== location.origin || url.pathname.replace(/\/$/, '') !== '/blog') return;
        if (
            anchor.id !== 'reset-filters' &&
            !anchor.hasAttribute('data-tag') &&
            !anchor.closest('.post-tags') &&
            !anchor.closest('.catalog-empty')
        ) {
            return;
        }
        event.preventDefault();
        selectedTag.value = url.searchParams.get('tag') || '';
        if (anchor.id === 'reset-filters' || anchor.closest('.catalog-empty')) {
            input.value = '';
            sort.value = 'latest';
        }
        changeFilters();
    };
    document.getElementById('blog-app')!.addEventListener('click', tagClick);
    more.addEventListener('click', (event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void load(false);
    });
    window.addEventListener('popstate', () => {
        const params = new URLSearchParams(location.search);
        if (params.has('cursor')) {
            location.reload();
            return;
        }
        input.value = params.get('q') || '';
        selectedTag.value = params.get('tag') || '';
        sort.value = params.get('sort') || 'latest';
        changeFilters(false);
    });

    // Save snapshot ONLY when navigating from the blog list into a blog detail page.
    list.addEventListener(
        'click',
        (event) => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
            const target = event.target as Element | null;
            const link = target?.closest<HTMLAnchorElement>('a.post-title, a.post-cover');
            if (!link) return;
            const card = link.closest<HTMLElement>('article.post-row[data-post-slug]');
            saveBlogListState(sessionStorage, {
                url: currentUrl(),
                page,
                options,
                scrollY: window.scrollY,
                clickedSlug: card?.dataset.postSlug || '',
                clickedViewportTop: card ? card.getBoundingClientRect().top : 120,
                savedAt: Date.now(),
                fromBlogList: true,
                restoreOnLoad: false,
            });
        },
        true,
    );

    // Handle bfcache restoration when returning via browser Back/Forward.
    window.addEventListener('pageshow', (event) => {
        if (!event.persisted) return;
        const cached = readBlogListState(sessionStorage);
        if (!cached || cached.url !== currentUrl()) return;
        clearBlogListState(sessionStorage);
        const targetY = computeRestoreScrollY(cached);
        if (Math.abs(window.scrollY - targetY) > 60) {
            instantScrollTo(targetY);
        }
        highlightRestoredCard(cached.clickedSlug);
    });

    document.documentElement.classList.add('catalog-enhanced');

    // Attempt one-shot restoration before attaching the infinite-scroll observer.
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const savedState = readBlogListState(sessionStorage);
    if (
        !initial.error &&
        shouldRestoreBlogListState(savedState, {
            currentUrl: currentUrl(),
            navType: navigation?.type,
        })
    ) {
        const cached = savedState!;
        clearBlogListState(sessionStorage);
        if ('scrollRestoration' in history) {
            history.scrollRestoration = 'manual';
        }
        page = cached.page;
        options = cached.options;
        failed = false;
        update(true);

        const initialTargetY = computeRestoreScrollY(cached);
        instantScrollTo(initialTargetY);

        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                const refinedY = computeRestoreScrollY(cached);
                if (Math.abs(window.scrollY - refinedY) > 4) {
                    instantScrollTo(refinedY);
                }
                highlightRestoredCard(cached.clickedSlug);
                startInfiniteScroll();
            });
        });
    } else {
        startInfiniteScroll();
    }
}
