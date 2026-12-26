// Disposable Worker with real SQLite-backed objects. No provider, account or disk state.
const { Miniflare } = require("miniflare");
const { buildSync } = require("esbuild");
const config = require("../backend/wrangler.json");

exports.localWorker = function localWorker(bindings = {}) {
  const bundle = buildSync({
    entryPoints: [require.resolve("../backend/src/index.ts")],
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
  });
  return new Miniflare({
    script: bundle.outputFiles[0].text,
    modules: true,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    host: "127.0.0.1", port: 0,
    bindings: { ...config.vars, ...bindings },
    durableObjects: Object.fromEntries(config.durable_objects.bindings.map(binding =>
      [binding.name, { className: binding.class_name, useSQLite: true }])),
    outboundService: () => new Response("External traffic disabled", { status: 503 }),
  });
};
