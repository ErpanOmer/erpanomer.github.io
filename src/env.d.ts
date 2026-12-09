/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />
/// <reference types="@astrojs/cloudflare" />

type Fetcher = import("@cloudflare/workers-types").Fetcher;
type D1Database = import("@cloudflare/workers-types").D1Database;
type ENV = {
    BLOG_DB: D1Database;
    GET_FANS_WORKER: Fetcher;
    WEBSITE_ADMIN_TOKEN: any;
};

type Runtime = import("@astrojs/cloudflare").Runtime<ENV>;

declare namespace App {
    interface Locals extends Runtime {
        viewCount?: number | null;
    }
}
