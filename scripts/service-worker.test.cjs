const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");

function fixture() {
  const listeners = {};
  const data = new Map([["/", "home"], ["/index.html", "home"]]);
  const removed = [];
  const origin = "https://example.test";
  const self = {
    location:{origin},
    clients:{claim:async()=>{}},
    addEventListener:(type,fn)=>{listeners[type]=fn},
  };
  const caches = {
    keys:async()=>["nukechat-v-offline-core","nukechat-v-old","calendar"],
    delete:async name=>removed.push(name),
    open:async()=>({
      put:async (k,v)=>data.set(k, await v.text()),
      match:async key=>data.has(key)?new Response(data.get(key)):null,
    }),
    match:async key=>data.has(key)?new Response(data.get(key)):null,
  };
  vm.runInNewContext(fs.readFileSync(require.resolve("../frontend/public/sw.js"),"utf8"), {
    self,caches,URL,Response,AbortController,setTimeout,clearTimeout,
    fetch:async()=>new Response("new page")
  });
  return {
    data,removed,
    async invoke(event,url) {
      const pending = [];
      const enqueue = p => pending.push(p);
      listeners[event]({request:{url:new URL(url||"/",origin).href, method:"GET",mode:"navigate"},
        waitUntil:enqueue,respondWith:enqueue});
      await Promise.all(pending);
      await new Promise(resolve=>setImmediate(resolve));
      return pending.length;
    }
  };
}

test("activation leaves unrelated caches intact", async()=>{
  const f = fixture(); await f.invoke("activate");
  assert.deepEqual(f.removed,["nukechat-v-old"]);
});
test("article navigation does not overwrite the offline home page",async()=>{
  const f = fixture(); await f.invoke("fetch","/blog/example/");
  assert.equal(f.data.get("/"),"home");
  assert.equal(f.data.get("/index.html"),"home");
});
test("network-only API, sockets and third-party requests",async()=>{
  const f = fixture();
  for(const path of ["/api/ping","/ws/room/TEST1234","https://static.example.test/page"]) {
    assert.equal(await f.invoke("fetch",path),0);
  }
});
