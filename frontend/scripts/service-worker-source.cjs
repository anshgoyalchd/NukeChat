// Compile the same asset list for the deployed worker and in-memory browser tests.
module.exports = function serviceWorkerSource(source, assets, cacheName) {
  return source
    .replace(/const CACHE_NAME = ["'][^"']+["'];/, `const CACHE_NAME = "${cacheName}";`)
    .replace(/const STATIC_ASSETS = \[[^\]]*\];/s,
      `const STATIC_ASSETS = ${JSON.stringify(assets, null, 2)};`);
};
