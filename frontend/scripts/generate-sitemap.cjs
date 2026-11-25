const fs = require('fs');
const path = require('path');

// Extract slugs from posts.ts
const postsPath = path.resolve(__dirname, '../src/blog/posts.ts');
const postsContent = fs.readFileSync(postsPath, 'utf-8');

const slugRegex = /slug:\s*'([^']+)'/g;
const slugs = [];
let match;
while ((match = slugRegex.exec(postsContent)) !== null) {
  slugs.push(match[1]);
}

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

const publicSitemap = path.resolve(__dirname, '../public/sitemap.xml');
fs.writeFileSync(publicSitemap, xml, 'utf-8');
console.log(`[generate-sitemap] Wrote ${urls.length} URLs to: ${publicSitemap}`);

const distDir = path.resolve(__dirname, '../dist');
if (fs.existsSync(distDir)) {
  const distSitemap = path.join(distDir, 'sitemap.xml');
  fs.writeFileSync(distSitemap, xml, 'utf-8');
  console.log(`[generate-sitemap] Copied sitemap to dist: ${distSitemap}`);
}
