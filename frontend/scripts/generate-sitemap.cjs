const fs = require('fs');
const path = require('path');

const { BLOG_POSTS } = require("../src/blog/posts.ts");
const slugs = BLOG_POSTS.map(post => post.slug);

console.log(`[generate-sitemap] Found ${slugs.length} blog post slugs.`);

const today = new Date().toISOString().split('T')[0];

// In Cloudflare Pages, directories are served canonical with trailing slash (200 OK without 308 redirect)
const urls = [
  { loc: 'https://nuke-chat.pages.dev/', priority: '1.0', changefreq: 'daily' },
  { loc: 'https://nuke-chat.pages.dev/blog/', priority: '0.9', changefreq: 'weekly' },
  ...slugs.map(s => ({
    loc: `https://nuke-chat.pages.dev/blog/${s}/`,
    priority: '0.8',
    changefreq: 'monthly'
  })),
  { loc: 'https://nuke-chat.pages.dev/privacy/', priority: '0.4', changefreq: 'monthly' },
  { loc: 'https://nuke-chat.pages.dev/terms/', priority: '0.4', changefreq: 'monthly' }
];

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(u => `  <url>
    <loc>${u.loc}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`).join('\n')}
</urlset>
`;

const sitemap = path.resolve(__dirname, "../dist/sitemap.xml");
fs.writeFileSync(sitemap, xml, "utf8");
