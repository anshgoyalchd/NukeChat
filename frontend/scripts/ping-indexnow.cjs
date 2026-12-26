const https = require('https');
const { BLOG_POSTS } = require("../src/blog/posts.ts");
const slugs = BLOG_POSTS.map(post => post.slug);

const cleanUrls = [
  'https://nuke-chat.pages.dev/',
  'https://nuke-chat.pages.dev/blog/',
  'https://nuke-chat.pages.dev/privacy/',
  'https://nuke-chat.pages.dev/terms/',
  ...slugs.map(s => `https://nuke-chat.pages.dev/blog/${s}/`)
];

const data = JSON.stringify({
  host: 'nuke-chat.pages.dev',
  key: '63de4f9011714bcfa2e171bcf58d5918',
  keyLocation: 'https://nuke-chat.pages.dev/63de4f9011714bcfa2e171bcf58d5918.txt',
  urlList: cleanUrls
});

const options = {
  hostname: 'api.indexnow.org',
  port: 443,
  path: '/indexnow',
  method: 'POST',
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data)
  }
};

console.log(`Sending ping request to IndexNow (Bing/Yandex) with ${cleanUrls.length} canonical URLs...`);

const req = https.request(options, (res) => {
  console.log(`IndexNow Status Code: ${res.statusCode}`);
  let responseBody = '';
  res.on('data', (chunk) => {
    responseBody += chunk;
  });
  res.on('end', () => {
    if (res.statusCode === 200 || res.statusCode === 202) {
      console.log(`Success! IndexNow has accepted URLs for crawl queue (Status: ${res.statusCode}).`);
    } else {
      console.warn(`IndexNow returned status ${res.statusCode}: ${responseBody}`);
    }
  });
});

req.on('error', (error) => {
  console.error(`IndexNow ping failed (non-critical): ${error.message}`);
});

req.write(data);
req.end();
