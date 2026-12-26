const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { onRequest } = require("../frontend/functions/api/[[path]].js");

test("Pages binds the API to the configured Worker and keeps static routes separate", () => {
  const frontend = path.resolve(__dirname, "../frontend");
  const config = fs.readFileSync(path.join(frontend, "wrangler.toml"), "utf8");
  const worker = require("../backend/wrangler.json");
  assert.ok(config.includes('binding = "ROOM_API"'));
  assert.ok(config.includes('service = "' + worker.name + '"'));
  assert.doesNotMatch(fs.readFileSync(path.join(frontend, "public/_redirects"), "utf8"), /^\/api\//m);
});

test("Pages forwards the join body and session and preserves Worker status and headers", async () => {
  const request = new Request("https://example.test/api/room/join?test=1", {
    method: "POST", headers: { "X-Session-ID": "fixture" }, body: JSON.stringify({ roomCode: "TEST1234" }),
  });
  const env = { ROOM_API: { async fetch(input) {
    assert.equal(input.url, request.url);
    assert.equal(input.method, "POST");
    assert.equal(input.headers.get("X-Session-ID"), "fixture");
    assert.deepEqual(await input.json(), { roomCode: "TEST1234" });
    return Response.json({ success: false }, { status: 429, headers: { "Retry-After": "60" } });
  } } };
  const response = await onRequest({ request, env });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "60");
  assert.deepEqual(await response.json(), { success: false });
});
