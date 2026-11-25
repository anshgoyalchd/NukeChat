const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const distDir = path.resolve(__dirname, '../dist');
const templatePath = path.join(distDir, 'index.html');

if (!fs.existsSync(templatePath)) {
  console.error('[prerender] dist/index.html does not exist. Run vite build first.');
  process.exit(1);
}

const template = fs.readFileSync(templatePath, 'utf-8');

// Bundle and load posts.ts
const postsSourcePath = path.resolve(__dirname, '../src/blog/posts.ts');
const buildResult = esbuild.buildSync({
  entryPoints: [postsSourcePath],
  write: false,
  format: 'cjs'
});

const m = { exports: {} };
eval('(function(module, exports){ ' + buildResult.outputFiles[0].text + ' })(m, m.exports)');
const BLOG_POSTS = m.exports.BLOG_POSTS || [];

console.log(`[prerender] Loaded ${BLOG_POSTS.length} blog posts.`);

function escapeHtml(str) {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function replaceMeta(html, { title, description, canonical, ogType, jsonLd, bodyContent }) {
  let res = html;

  // Title
  res = res.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(title)}</title>`);

  // Meta description
  res = res.replace(/<meta\s+name="description"\s+content="[\s\S]*?"\s*\/?>/i, `<meta name="description" content="${escapeHtml(description)}" />`);

  // Canonical
  res = res.replace(/<link\s+rel="canonical"\s+href="[\s\S]*?"\s*\/?>/i, `<link rel="canonical" href="${canonical}" />`);

  // Open Graph
  res = res.replace(/<meta\s+property="og:title"\s+content="[\s\S]*?"\s*\/?>/i, `<meta property="og:title" content="${escapeHtml(title)}" />`);
  res = res.replace(/<meta\s+property="og:description"\s+content="[\s\S]*?"\s*\/?>/i, `<meta property="og:description" content="${escapeHtml(description)}" />`);
  res = res.replace(/<meta\s+property="og:url"\s+content="[\s\S]*?"\s*\/?>/i, `<meta property="og:url" content="${canonical}" />`);
  if (ogType) {
    res = res.replace(/<meta\s+property="og:type"\s+content="[\s\S]*?"\s*\/?>/i, `<meta property="og:type" content="${ogType}" />`);
  }

  // Twitter
  res = res.replace(/<meta\s+name="twitter:title"\s+content="[\s\S]*?"\s*\/?>/i, `<meta name="twitter:title" content="${escapeHtml(title)}" />`);
  res = res.replace(/<meta\s+name="twitter:description"\s+content="[\s\S]*?"\s*\/?>/i, `<meta name="twitter:description" content="${escapeHtml(description)}" />`);
  res = res.replace(/<meta\s+name="twitter:url"\s+content="[\s\S]*?"\s*\/?>/i, `<meta name="twitter:url" content="${canonical}" />`);

  // Additional JSON-LD Schema
  if (jsonLd) {
    const scriptTag = `<script type="application/ld+json">\n${JSON.stringify(jsonLd, null, 2)}\n</script>\n  </head>`;
    res = res.replace('</head>', scriptTag);
  }

  // Pre-rendered Body Content inside <div id="root">
  if (bodyContent) {
    res = res.replace(/<div id="root">[\s\S]*?<\/body>/i, `<div id="root">${bodyContent}</div>\n  </body>`);
  }

  return res;
}

function writePage(subPath, content) {
  const targetDir = path.join(distDir, subPath);
  fs.mkdirSync(targetDir, { recursive: true });
  const targetFile = path.join(targetDir, 'index.html');
  fs.writeFileSync(targetFile, content, 'utf-8');
}

// 1. Prerender /blog (Index)
const blogIndexBody = `
  <main style="max-width: 900px; margin: 0 auto; padding: 40px 20px; font-family: Inter, system-ui, sans-serif; color: #1e293b;">
    <header style="text-align: center; margin-bottom: 48px;">
      <p style="text-transform: uppercase; font-size: 11px; font-weight: 800; letter-spacing: 1px; color: #f43f5e; margin-bottom: 8px;">💥 Nuke Chat Blog</p>
      <h1 style="font-size: 36px; font-weight: 900; color: #0f172a; margin-bottom: 12px; letter-spacing: -0.5px;">Technical Blog &amp; Privacy Resources</h1>
      <p style="font-size: 15px; color: #64748b; max-width: 600px; margin: 0 auto; line-height: 1.5;">Guides, architectural deep dives, and tutorials on WebRTC peer-to-peer networks, client-side AES-GCM encryption, and zero-log privacy architecture.</p>
    </header>
    <section style="display: grid; grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); gap: 24px;">
      ${BLOG_POSTS.map(p => `
        <article style="border: 1px solid #e2e8f0; border-radius: 20px; padding: 24px; background: #ffffff; display: flex; flex-direction: column;">
          <span style="font-size: 10px; font-weight: 800; text-transform: uppercase; color: #6366f1; margin-bottom: 10px;">${escapeHtml(p.category)} • ${escapeHtml(p.readTime)}</span>
          <h2 style="font-size: 17px; font-weight: 800; line-height: 1.3; margin-bottom: 10px;">
            <a href="/blog/${p.slug}" style="color: #0f172a; text-decoration: none;">${escapeHtml(p.title)}</a>
          </h2>
          <p style="font-size: 12px; color: #64748b; line-height: 1.5; flex-grow: 1; margin-bottom: 16px;">${escapeHtml(p.description)}</p>
          <a href="/blog/${p.slug}" style="font-size: 11px; font-weight: 700; color: #6366f1; text-decoration: none;">Read Article →</a>
        </article>
      `).join('\n')}
    </section>
    <footer style="margin-top: 60px; text-align: center; font-size: 13px; color: #64748b; border-top: 1px solid #e2e8f0; padding-top: 30px;">
      <a href="/" style="color: #6366f1; font-weight: 600; text-decoration: none;">← Return to Nuke Chat App</a>
    </footer>
  </main>
`;

const blogIndexHtml = replaceMeta(template, {
  title: 'Blog & Resources | Nuke Chat',
  description: 'Nuke Chat Technical Blog: Privacy guidelines, developer walkthroughs, and in-depth articles on P2P cryptography, WebRTC DataChannels, and serverless technology.',
  canonical: 'https://nuke-chat.pages.dev/blog/',
  ogType: 'website',
  bodyContent: blogIndexBody
});
writePage('blog', blogIndexHtml);
console.log('[prerender] Generated /blog/index.html');

// 2. Prerender each individual blog article /blog/:slug
BLOG_POSTS.forEach(p => {
  const sectionsHtml = (p.sections || []).map(s => {
    switch (s.type) {
      case 'heading':
        return `<h2 style="font-size: 22px; font-weight: 800; color: #0f172a; margin: 32px 0 12px; letter-spacing: -0.3px;">${escapeHtml(s.text)}</h2>`;
      case 'paragraph':
        return `<p style="font-size: 15px; line-height: 1.7; color: #334155; margin-bottom: 16px;">${escapeHtml(s.text)}</p>`;
      case 'quote':
        return `<blockquote style="border-left: 4px solid #6366f1; padding: 12px 20px; background: #f8fafc; color: #475569; font-style: italic; margin: 20px 0; border-radius: 4px;">${escapeHtml(s.text)}</blockquote>`;
      case 'list':
        return `<ul style="margin: 16px 0 20px 24px; color: #334155; font-size: 15px; line-height: 1.7;">${(s.items || []).map(it => `<li>${escapeHtml(it)}</li>`).join('')}</ul>`;
      case 'code':
        return `<pre style="background: #0f172a; color: #f8fafc; padding: 16px; border-radius: 12px; overflow-x: auto; font-size: 13px; line-height: 1.5; margin: 20px 0;"><code>${escapeHtml(s.code)}</code></pre>`;
      default:
        return '';
    }
  }).join('\n');

  const articleBody = `
    <article style="max-width: 760px; margin: 0 auto; padding: 40px 20px; font-family: Inter, system-ui, sans-serif;">
      <nav style="margin-bottom: 24px;">
        <a href="/blog/" style="font-size: 12px; font-weight: 700; color: #6366f1; text-decoration: none; text-transform: uppercase;">← Back to Blog</a>
      </nav>
      <header style="border-bottom: 1px solid #e2e8f0; padding-bottom: 24px; margin-bottom: 32px;">
        <span style="display: inline-block; font-size: 11px; font-weight: 800; text-transform: uppercase; color: #6366f1; background: #eef2ff; padding: 4px 10px; border-radius: 6px; margin-bottom: 12px;">${escapeHtml(p.category)}</span>
        <h1 style="font-size: 32px; font-weight: 900; color: #0f172a; line-height: 1.25; margin-bottom: 12px; letter-spacing: -0.5px;">${escapeHtml(p.title)}</h1>
        <p style="font-size: 13px; color: #64748b;">Published on ${escapeHtml(p.date)} · ${escapeHtml(p.readTime)} · By <a href="https://www.linkedin.com/in/anshgoyalchd/" style="color: #6366f1; text-decoration: none; font-weight: 600;">Ansh Goyal</a></p>
      </header>
      <div style="font-size: 15px; color: #334155; line-height: 1.7;">
        ${sectionsHtml}
      </div>
      <footer style="margin-top: 48px; border-top: 1px solid #e2e8f0; padding-top: 32px; text-align: center;">
        <p style="font-size: 14px; color: #64748b; margin-bottom: 16px;">Enjoying zero-knowledge communication? Try Nuke Chat now.</p>
        <a href="/" style="display: inline-block; background: #6366f1; color: #ffffff; padding: 12px 24px; border-radius: 999px; font-size: 13px; font-weight: 700; text-decoration: none;">Launch Nuke Chat →</a>
      </footer>
    </article>
  `;

  const articleCanonical = `https://nuke-chat.pages.dev/blog/${p.slug}/`;

  const articleJsonLd = {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    "headline": p.title,
    "description": p.description,
    "datePublished": "2026-10-15",
    "dateModified": "2026-11-20",
    "author": {
      "@type": "Person",
      "name": "Ansh Goyal",
      "url": "https://www.linkedin.com/in/anshgoyalchd/"
    },
    "publisher": {
      "@type": "Organization",
      "name": "Nuke Chat",
      "url": "https://nuke-chat.pages.dev"
    },
    "mainEntityOfPage": {
      "@type": "WebPage",
      "@id": articleCanonical
    }
  };

  const articleHtml = replaceMeta(template, {
    title: `${p.title} | Nuke Chat Blog`,
    description: p.description,
    canonical: articleCanonical,
    ogType: 'article',
    jsonLd: articleJsonLd,
    bodyContent: articleBody
  });

  writePage(`blog/${p.slug}`, articleHtml);
});
console.log(`[prerender] Generated ${BLOG_POSTS.length} article pages.`);

// 3. Prerender /privacy and /terms
const privacyBody = `
  <main style="max-width: 760px; margin: 0 auto; padding: 40px 20px; font-family: Inter, system-ui, sans-serif;">
    <nav style="margin-bottom: 24px;"><a href="/" style="font-size: 12px; font-weight: 700; color: #6366f1; text-decoration: none;">← Return Home</a></nav>
    <h1 style="font-size: 32px; font-weight: 900; color: #0f172a; margin-bottom: 16px;">Zero-Knowledge Privacy Policy</h1>
    <p style="font-size: 15px; line-height: 1.7; color: #334155;">Nuke Chat is architected from the ground up to collect zero personal data. We do not require account registration, passwords, email addresses, or phone numbers. Timed messages are encrypted client-side with AES-256-GCM. Peer-to-peer file transfers travel directly between browsers via WebRTC without touching our servers. All chat rooms and messages permanently evaporate upon room expiration or when nuked.</p>
  </main>
`;
const privacyHtml = replaceMeta(template, {
  title: 'Privacy Policy | Nuke Chat',
  description: 'Read Nuke Chat zero-knowledge privacy policy. We do not collect, request, or store any personal data, IP addresses, or message logs.',
  canonical: 'https://nuke-chat.pages.dev/privacy/',
  ogType: 'website',
  bodyContent: privacyBody
});
writePage('privacy', privacyHtml);
console.log('[prerender] Generated /privacy/index.html');

const termsBody = `
  <main style="max-width: 760px; margin: 0 auto; padding: 40px 20px; font-family: Inter, system-ui, sans-serif;">
    <nav style="margin-bottom: 24px;"><a href="/" style="font-size: 12px; font-weight: 700; color: #6366f1; text-decoration: none;">← Return Home</a></nav>
    <h1 style="font-size: 32px; font-weight: 900; color: #0f172a; margin-bottom: 16px;">Terms of Service</h1>
    <p style="font-size: 15px; line-height: 1.7; color: #334155;">Nuke Chat is a free, ephemeral communication utility provided on an "as is" basis. By creating or joining a room, you acknowledge that conversations are temporary and self-destruct upon expiration or via the democratic Nuke Vote. You agree not to transmit illegal or abusive content.</p>
  </main>
`;
const termsHtml = replaceMeta(template, {
  title: 'Terms of Service | Nuke Chat',
  description: 'Read Nuke Chat terms of service. Ephemeral, self-destructing rooms with client-side encryption and zero database retention.',
  canonical: 'https://nuke-chat.pages.dev/terms/',
  ogType: 'website',
  bodyContent: termsBody
});
writePage('terms', termsHtml);
console.log('[prerender] Generated /terms/index.html');

console.log('[prerender] All pages pre-rendered successfully!');
