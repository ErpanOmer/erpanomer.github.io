import { defineConfig, passthroughImageService } from 'astro/config';
import tailwind from '@astrojs/tailwind';
import path from 'path';
import sitemap from '@astrojs/sitemap';
import cloudflare from '@astrojs/cloudflare';
import { remarkModifiedTime } from './remark-modified-time.mjs';
import { remarkReadingTime } from './remark-reading-time.mjs';

// Sitemap: https://erpanomer.nurverse.com/projects/leetcode/sitemap.xml
// Sitemap: https://erpanomer.nurverse.com/projects/learning/sitemap.xml

export default defineConfig({
  site: 'https://erpanomer.nurverse.com',
  base: '/',
  output: 'server',

  adapter: cloudflare({
    imageService: 'passthrough',
  }),
  image: {
    service: passthroughImageService(),
  },

  integrations: [
    tailwind({
      applyBaseStyles: false,
    }),
    sitemap({
      customSitemaps: [
        'https://erpanomer.nurverse.com/projects/leetcode/sitemap.xml',
        'https://erpanomer.nurverse.com/projects/learning/sitemap.xml',
        'https://erpanomer.nurverse.com/sitemap-blog.xml',
      ],
    }),
  ],

  vite: {
    resolve: {
      alias: {
        '@': path.resolve('src'),
      },
    },
  },

  server: {
    open: true,
  },
  markdown: {
    remarkPlugins: [remarkModifiedTime, remarkReadingTime],
    shikiConfig: {},
  },
});
