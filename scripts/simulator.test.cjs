// Execute the simulator against fake sockets, timers and a dashboard callback only.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const source = fs.readFileSync(require.resolve("./simulate-classroom.cjs"), "utf8");

function fixture(result = { success: true, roomCode: "ABCDEF12", hostKey: "fake-local-key" }) {
  const timers = new Set();
  const logs = [];
  const urls = [];
  let handle, bind;
  const timer = fn => { timers.add(fn); return fn; };
  class Socket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) { urls.push(url); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  }
  const api = vm.runInNewContext(source +
    "\n({state, spawnBot, ensureRoom, startDashboardServer});", {
    module:{},
    require(name) {
      if (name === "http") return { createServer(fn) {
        handle = fn;
        return { listen(_port, host) { bind = host; } };
      }};
      if (name === "crypto") return require("node:crypto");
      throw new Error("Unexpected dependency " + name);
    },
    process: { env:{}, argv:["node","script","--count=2"] },
    console: {log: (...args) => logs.push(args.join(" "))},
    fetch: async url => { urls.push(url); return {ok:result.success, json:async()=>result}; },
    WebSocket: Socket, URL, setTimeout:timer, setInterval:timer,
    clearTimeout:id=>timers.delete(id), clearInterval:id=>timers.delete(id),
    Date, performance,
  });
  function page(url) {
    let text;
    handle({url,headers:{}},{writeHead(){},end(body){text=body;}});
    return text;
  }
  return {...api, timers, urls, logs, page, bind:()=>bind};
}

test("failed creation never redirects bots to another classroom", async()=>{
  const f = fixture({success:false});
  await assert.rejects(f.ensureRoom());
  assert.equal(f.state.roomCode,"");
});

test("default endpoints and dashboard stay on loopback, host key stays out of logs and status", async()=>{
  const f = fixture();
  await f.ensureRoom();
  f.spawnBot(0).connect();
  f.startDashboardServer();
  assert.equal(f.bind(),"127.0.0.1");
  for (const url of f.urls) assert.equal(new URL(url).hostname,"127.0.0.1");
  const page = f.page("/");
  assert.match(page,/ABCDEF12/);
  assert.match(page,/Student Roster \(2\)/);
  assert.doesNotMatch(page,/\$\{state\.|https:\/\/cdn\./);
  assert.doesNotMatch(page + f.logs.join(" ") + f.page("/api/status"),/fake-local-key/);
  const script = page.match(/<script>([\s\S]+?)<\/script>/)[1];
  assert.doesNotThrow(()=>new vm.Script(script));
});

test("active hand count equals unique raised students and resets on disconnect",()=>{
  const f = fixture();
  const bot = f.spawnBot(0);
  bot.connect();
  bot.ws.onopen();
  bot.raiseHand();
  bot.raiseHand();
  assert.equal(f.state.handsRaisedCount,1);
  assert.equal(bot.ws.sent.filter(item=>item.type==="MESSAGE_SENT").length,1);
  bot.disconnect();
  assert.equal(f.state.handsRaisedCount,0);
  assert.equal(f.timers.size,0);
});

test("stale close cannot clear a new connection or its timers",()=>{
  const f = fixture();
  const bot = f.spawnBot(0);
  bot.connect();
  const old = bot.ws;
  old.onopen();
  bot.disconnect();
  bot.connect();
  bot.ws.onopen();
  old.onclose();
  assert.equal(f.state.connectedCount,1);
  assert.equal(f.timers.size,1);
  bot.ws.onclose();
  assert.equal(f.timers.size,0);
});

test("a ping sample is published only when the server responds",()=>{
  const f = fixture();
  const bot = f.spawnBot(0);
  bot.connect();
  bot.ws.onopen();
  const [heartbeat] = f.timers;
  heartbeat();
  assert.equal(bot.pingMs,null);
  bot.ws.onmessage({data:JSON.stringify({type:"PONG"})});
  assert.ok(Number.isFinite(bot.pingMs) && bot.pingMs >= 0);
});
