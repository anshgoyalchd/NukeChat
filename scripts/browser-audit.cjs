// Run with Node 24, puppeteer-core and a local Chrome/Edge executable. No deployment or external ICE.
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const { once } = require("node:events");
const { localWorker } = require("./local-worker.cjs");
const serviceWorkerSource = require("../frontend/scripts/service-worker-source.cjs");
const puppeteer = require("puppeteer-core");
const origin = "http://127.0.0.1:4173";
const root = path.resolve(__dirname, "../frontend");
const click = async (page, text) => {
  const handle = await page.waitForFunction(label => [...document.querySelectorAll("button")].find(
    el => el.textContent.trim().toLowerCase() === label.toLowerCase() && !el.disabled), {}, text);
  await handle.click();
};
const visible = (p, s) => p.waitForFunction(t => document.body.innerText.toLowerCase().includes(t.toLowerCase()), {}, s);
const enter = async p => click(p, "Enter chat room");
const count = (p, n) => p.waitForFunction(expected =>
  document.querySelector('[title="View participants"]')?.innerText.trim() === String(expected), {}, n);

async function main() {
  const mf = localWorker();
  let browser, server;
  try {
    const base = (await mf.ready).origin;
    process.chdir(root);
    const vite = await import("vite");
    const {output} = await vite.build({ root, envFile:false, logLevel:"error",
      define: {"import.meta.env.VITE_BACKEND_URL": JSON.stringify(base)},
      build:{write:false} });
    const files = new Map(output.map(f => ["/"+f.fileName, f.code ?? f.source]));
    for (const name of fs.readdirSync(path.join(root,"public"), {withFileTypes:true})) {
      if (name.isFile()) files.set("/"+name.name, fs.readFileSync(path.join(root,"public",name.name)));
    }
    const assets = ["/", ...files.keys()].filter(name=>!name.startsWith("/google") &&
      !name.startsWith("/63de") && !["/sw.js","/_redirects"].includes(name));
    files.set("/sw.js",serviceWorkerSource(files.get("/sw.js").toString(),assets,"nukechat-v-test"));
    server = http.createServer((req,res)=>{
      const url = new URL(req.url, origin);
      const name = files.has(url.pathname) ? url.pathname : "/index.html";
      const mime = {".html":"text/html", ".css":"text/css", ".js":"text/javascript",
        ".webmanifest":"application/manifest+json", ".png":"image/png", ".svg":"image/svg+xml"};
      res.setHeader("Content-Type",mime[path.extname(name)] || "application/octet-stream");
      res.end(files.get(name));
    }).listen(4173,"127.0.0.1");
    await once(server,"listening");
    browser = await puppeteer.launch({
      headless:true, protocolTimeout:30000,
      executablePath:process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe",
      pipe: /msedge\.exe$/i.test(process.env.CHROME_PATH || ""),
      args:["--disable-background-networking","--no-first-run","--disable-sync",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1","--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream","--disable-features=WebRtcHideLocalIpsWithMdns"],
    });
    const cases = [];
    const test = (name, fn) => cases.push([name, fn]);
    const api = async (path, body) => {
      const r = await fetch(base + "/api/" + path, {method:"POST", body:JSON.stringify(body)});
      return r.json();
    };
    test("cancel ignores delayed matchmaking response", async open => {
      const p = await open("/");
      // Deliberately deliver a response after cancellation even if the transport ignores abort.
      await p.evaluate(()=>{
        const nativeFetch = window.fetch;
        window.fetch = (url,opts) => String(url).endsWith("/api/matchmake")
          ? new Promise(resolve=>{window.deliverMatch=()=>resolve(Response.json({
            success:true,roomCode:"TEST1234",salt:"00"
          }));}) : nativeFetch(url,opts);
      });
      await click(p,"Random Match");
      await p.waitForFunction(()=>!!window.deliverMatch);
      await click(p,"Cancel");
      await p.evaluate(()=>window.deliverMatch());
      await new Promise(r=>setTimeout(r,400));
      assert.ok(await p.$('[aria-label="Room Code"]'),"late match reopened cancelled flow");
    });
    test("offline rejoin retains alphanumeric code", async open => {
      const p = await open("/");
      await p.evaluate(async()=>{await navigator.serviceWorker.ready});
      await p.setOfflineMode(true);
      await p.type('[aria-label="Room Code"]',"AB3D7K9M");
      await click(p,"Join");
      await click(p,"⚡ Join Offline (AB3D7K9M)");
      await visible(p,"Confirm Room Entry");
      assert.ok(await p.evaluate(()=>document.body.innerText.includes("AB3D7K9M")),"lost letters in room code");
      await enter(p);
      await p.waitForSelector('[title="Offline Wi-Fi QR Pairing"]');
      const expiry = await p.evaluate(()=>localStorage.getItem("nukechat_active_room_expires_at"));
      await p.reload();
      await click(p,"Rejoin room (AB3D7K9M)");
      await click(p,"Join Offline (AB3D7K9M)");
      await enter(p);
      await p.waitForSelector('[title="Offline Wi-Fi QR Pairing"]');
      assert.equal(await p.evaluate(()=>localStorage.getItem("nukechat_active_room_expires_at")),expiry);
    });
    test("full room response is not a missing room", async open => {
      const p = await open("/", async req=>{
        if (req.url().endsWith("/api/room/join") && req.method()==="POST") {
          await req.respond({status:403,headers:{"Access-Control-Allow-Origin":origin},
            contentType:"application/json", body:JSON.stringify({success:false,error:"Room is full"})});
          return true;
        }
      });
      await p.type('[aria-label="Room Code"]',"AB3D7K9M");
      await click(p,"Join");
      await p.waitForSelector("form .text-amber-950");
      assert.ok(await p.evaluate(()=>/room is full/i.test(document.body.innerText) && !/join offline/i.test(document.body.innerText)));
    });
    test("storage denial gives recovery steps without breaking public pages", async open => {
      const p = await open("/");
      await p.evaluateOnNewDocument(()=>{
        Object.defineProperty(window, "sessionStorage", {get(){throw new DOMException("Blocked","SecurityError");}});
      });
      await p.reload();
      await visible(p,"Browser storage is unavailable");
      await p.goto(origin + "/blog");
      await p.waitForSelector('a[href^="/blog/"]');
    });
    test("a failed room marker write leaves no partial active session", async open => {
      const p = await open("/?join=TEST1234", async req=>{
        if (!req.url().endsWith("/api/room/join")) return;
        await req.respond({status:200,headers:{"Access-Control-Allow-Origin":origin},
          contentType:"application/json",body:JSON.stringify({success:true,type:"timed",roomCode:"TEST1234",
            salt:"00",expiresAt:new Date(Date.now()+60000).toISOString()})});
        return true;
      });
      await visible(p,"Confirm Room Entry");
      await p.evaluate(()=>{
        const put = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key === "nukechat_active_room_code") throw new DOMException("No space","QuotaExceededError");
          return put.call(this,key,value);
        };
      });
      await enter(p);
      await visible(p,"Could not save the room session");
      assert.ok(await p.evaluate(()=>!Object.keys(localStorage).some(key=>key.startsWith("nukechat_active_room_"))));
    });
    test("expired room cleanup clears files even with an idle IndexedDB connection", async open => {
      const p = await open("/");
      await p.waitForSelector('[aria-label="Room Code"]');
      await p.evaluate(async()=>{
        const db = await new Promise((resolve,reject)=>{
          const req = indexedDB.open("nukechat_db",1);
          req.onupgradeneeded=()=>{
            req.result.createObjectStore("files",{keyPath:"fileId"}).createIndex("senderId","senderId");
            req.result.createObjectStore("chunks",{keyPath:"chunkKey"}).createIndex("fileId","fileId");
          };
          req.onsuccess=()=>resolve(req.result);
          req.onerror=()=>reject(req.error);
        });
        window.heldDb = db;
        await new Promise((resolve,reject)=>{
          const tx = db.transaction(["files","chunks"],"readwrite");
          tx.objectStore("files").put({fileId:"f",senderId:"peer"});
          tx.objectStore("chunks").put({chunkKey:"f_0",fileId:"f"});
          tx.oncomplete=resolve;
          tx.onabort=()=>reject(tx.error);
        });
        localStorage.setItem("nukechat_active_room_code","EXPD1234");
        localStorage.setItem("nukechat_active_room_expires_at",new Date(0).toISOString());
        localStorage.setItem("nukechat_host_key_EXPD1234","fixture");
      });
      const q = await open("/", null, p.browserContext());
      await q.waitForSelector('[aria-label="Room Code"]');
      await p.waitForFunction(async()=>{
        const counts = await Promise.all(["files","chunks"].map(store=>new Promise(resolve=>{
          const req = window.heldDb.transaction(store).objectStore(store).count();
          req.onsuccess=()=>resolve(req.result);
        })));
        return counts.every(n=>n===0) && !localStorage.getItem("nukechat_active_room_code") &&
          !localStorage.getItem("nukechat_host_key_EXPD1234");
      });
      await p.evaluate(()=>window.heldDb.close());
    });
    test("one room per browser across invite links and tabs", async open => {
      const a = await api("room/create",{type:"timed"});
      const b = await api("room/create",{type:"timed"});
      const p = await open("/?join="+a.roomCode);
      await enter(p);
      await count(p,1);
      const q = await open("/join/"+b.roomCode, null, p.browserContext());
      await visible(q,"Rejoin room");
      assert.ok(await q.evaluate(code=>!document.body.innerText.includes("Confirm Room Entry") &&
        localStorage.getItem("nukechat_active_room_code") === code,a.roomCode));
      await click(q,"Exit current room");
      await p.waitForSelector('[aria-label="Room Code"]');
      // Queue both confirmations while a third lock holder prevents either
      // from committing. Only the first claimant can publish its room.
      const x = await open("/?join="+a.roomCode);
      const y = await open("/?join="+b.roomCode, null, x.browserContext());
      await Promise.all([visible(x,"Confirm Room Entry"),visible(y,"Confirm Room Entry")]);
      await x.evaluate(()=>{
        void navigator.locks.request("nukechat-active-room",()=>new Promise(resolve=>{
          window.releaseEntry = resolve;
          setTimeout(resolve, 15000);
        }));
      });
      await x.waitForFunction(()=>!!window.releaseEntry,{polling:100});
      await Promise.all([x,y].map(page=>page.evaluate(()=>{
        const button = [...document.querySelectorAll("button")].find(b=>b.textContent.trim().toLowerCase()==="enter chat room");
        if (!button || button.disabled) throw new Error("Entry button unavailable");
        button.click();
      })));
      await x.waitForFunction(async()=>(await navigator.locks.query()).pending.filter(l=>l.name==="nukechat-active-room").length===2,{polling:100});
      await x.evaluate(()=>window.releaseEntry());
      await x.waitForFunction(()=>!!localStorage.getItem("nukechat_active_room_code"));
      const winner = await x.evaluate(()=>localStorage.getItem("nukechat_active_room_code"));
      assert.ok([a.roomCode,b.roomCode].includes(winner));
      const [chat,home] = winner===a.roomCode ? [x,y] : [y,x];
      await chat.waitForSelector('[title="View participants"]');
      await visible(home,"Rejoin room");
      assert.equal(await home.evaluate(()=>localStorage.getItem("nukechat_active_room_code")),winner);
    });
    test("two users, encrypted timed delivery, refresh, majority vote and removal", async open => {
      const p = await open("/");
      await click(p,"Create Room");
      await click(p,"OpenPublic match");
      const created = p.waitForResponse(r=>r.url().endsWith("/room/create") && r.request().method()==="POST");
      await click(p,"Create Chat");
      const {roomCode} = await (await created).json();
      await enter(p);
      await count(p,1);
      assert.equal((await (await fetch(base+"/api/matchmake")).json()).roomCode,roomCode);
      const q = await open("/#/join/"+roomCode);
      await enter(q);
      await Promise.all([count(p,2),count(q,2)]);
      assert.equal((await api("room/join",{roomCode})).participantCount,2);
      await p.type("textarea","Hello QA 42");
      await p.keyboard.press("Enter");
      await visible(q,"Hello QA 42");
      await q.reload();
      await click(q,"Rejoin room ("+roomCode+")");
      await enter(q);
      await visible(q,"Hello QA 42");
      await count(p,2);
      for (const page of [p,q]) assert.equal(await page.evaluate(()=>(document.body.innerText.match(/Hello QA 42/g)||[]).length),1);
      await p.click('[title="Nuke room"]');
      await visible(q,"1 of 2");
      await q.click('[title="Nuke room"]');
      await Promise.all([visible(p,"CHAT NUKED"),visible(q,"CHAT NUKED")]);
      assert.equal((await api("room/join",{roomCode})).success,false);
      assert.equal((await fetch(base+"/api/matchmake")).status,202);
      for (const page of [p,q]) assert.deepEqual(await page.evaluate(code=>[
        localStorage.getItem("nukechat_active_room_code"),localStorage.getItem("nukechat_host_key_"+code),
        localStorage.getItem("nukechat_salt_"+code),sessionStorage.getItem("nukechat_is_creator_"+code)]
        .map(value=>value===null),roomCode),[true,true,true,true]);
    });
    test("P2P text and two simultaneous, checksum-verified downloads",async open=>{
      const {roomCode} = await api("room/create",{type:"p2p"});
      const p = await open("/?join="+roomCode);
      await enter(p); await count(p,1);
      const q = await open("/?join="+roomCode);
      await enter(q); await count(q,2);
      await p.waitForSelector('[title^="1 P2P Direct"]');
      await p.type("textarea","mesh-42");
      await p.keyboard.press("Enter");
      await visible(q,"mesh-42");
      await p.evaluate(()=>{
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from({length:65537},(_,i)=>i%251)],"qa.bin",{type:"application/octet-stream"}));
        const input = document.querySelector('input[type="file"]');
        input.files = dt.files; input.dispatchEvent(new Event("change",{bubbles:true}));
      });
      await visible(q,"Download via P2P");
      const late = await open("/?join="+roomCode);
      await enter(late); await count(late,3);
      await late.waitForSelector('[title^="2 P2P Direct"]');
      await visible(late,"Download via P2P");
      await Promise.all([q,late].map(async recipient => {
        await click(recipient,"Download via P2P");
        await recipient.waitForSelector('a[download="qa.bin"]');
        await visible(recipient,"Checksum matched");
        assert.ok(await recipient.evaluate(async()=>{
          const file = await fetch(document.querySelector('a[download="qa.bin"]').href);
          const bytes = new Uint8Array(await file.arrayBuffer());
          return bytes.length===65537 && bytes.every((b,i)=>b===i%251);
        }));
      }));
      if (process.argv.includes("--large")) {
        const started = Date.now();
        await p.evaluate(()=>{
          const dt = new DataTransfer();
          dt.items.add(new File([new Uint8Array(100*1024*1024).fill(77)],"limit.bin"));
          const input = document.querySelector('input[type="file"]');
          input.files = dt.files; input.dispatchEvent(new Event("change",{bubbles:true}));
        });
        await click(q,"Download via P2P");
        // Measure forward progress separately from throughput. A 100 MiB
        // transfer may exceed two minutes on a busy development machine.
        let progress = -1;
        let moved = Date.now();
        try {
          for (;;) {
            const state = await q.evaluate(()=>({
              done:!!document.querySelector('a[download="limit.bin"]'),
              percent:Number(document.body.innerText.match(/(\d+)%/)?.[1] || 0),
              failed:!!document.querySelector('[role="alert"]'),
            }));
            assert.equal(state.failed,false,"Receiver reported an error");
            if (state.done) break;
            if (state.percent > progress) {
              if (Math.floor(state.percent / 20) !== Math.floor(progress / 20)) {
                console.log("100 MiB received %d%% after %d ms",state.percent,Date.now()-started);
              }
              progress = state.percent;
              moved = Date.now();
            }
            assert.ok(Date.now()-moved < 45000,"Transfer stopped making progress");
            assert.ok(Date.now()-started < 360000,"Transfer exceeded six minutes");
            await new Promise(resolve=>setTimeout(resolve,1000));
          }
        } catch (error) {
          for (const [side,page] of [["sender",p],["receiver",q]]) {
            console.error(side, await page.evaluate(()=>({
              progress:document.body.innerText.match(/\d+%/g), error:!!document.querySelector('[role="alert"]'),
              visible:document.visibilityState,
            })));
          }
          throw error;
        }
        assert.ok(await q.evaluate(async()=>{
          const file = await fetch(document.querySelector('a[download="limit.bin"]').href);
          const bytes = new Uint8Array(await file.arrayBuffer());
          return document.body.innerText.split("Checksum matched").length === 3 &&
            bytes.length === 100*1024*1024 && bytes.every(b=>b===77);
        }));
        console.log("PASS exact 100 MiB P2P transfer and checksum in %d ms", Date.now()-started);
      }
      await p.click('[title="Leave room"]');
      await click(p,"Leave Room");
      await q.waitForFunction(()=>!document.querySelector('a[download="qa.bin"]'),{timeout:18000});
      await q.waitForFunction(async()=>{
        const db = await new Promise(resolve=>{
          const request = indexedDB.open("nukechat_db");
          request.onsuccess=()=>resolve(request.result);
        });
        try {
          const counts = await Promise.all(["chunks","files"].map(name=>new Promise(resolve=>{
            const req = db.transaction(name).objectStore(name).count();
            req.onsuccess=()=>resolve(req.result);
          })));
          return counts.every(n=>n===0);
        } finally {db.close();}
      });
    });
    test("Meet host and attendee Q&A",async open=>{
      const p = await open("/");
      await click(p,"Create Room");
      await click(p,"Local MeetLAN");
      const created = p.waitForResponse(r=>r.url().endsWith("/room/create") && r.request().method()==="POST");
      await click(p,"Start Local Meet");
      const {roomCode} = await (await created).json();
      await enter(p); await visible(p,"Start Screen Share");
      const q = await open("/?join="+roomCode);
      await enter(q);
      await q.waitForSelector('[title="Raise Hand"]');
      await click(p,"Camera");
      await click(p,"Start Camera Broadcast");
      await visible(p,"Stop Broadcast");
      await q.waitForFunction(()=>[...document.querySelectorAll("video")].some(
        video=>video.srcObject && video.videoWidth>0 && video.currentTime>0));
      await click(p,"Stop Broadcast");
      await visible(p,"Start Camera Broadcast");
      await q.click('[title="Raise Hand"]');
      await q.click('[title="Classroom Q&A"]');
      await p.click('[title="Classroom Q&A"]');
      await visible(p,"raised their hand!");
      const input = '[placeholder="Ask question or paste code..."]';
      await q.waitForSelector(input);
      await q.type(input, "question 42"); await q.keyboard.press("Enter");
      await visible(p,"question 42");
      assert.equal(await p.evaluate(()=>(document.body.innerText.match(/question 42/g)||[]).length),1);
    });
    test("mobile blog navigation and offline reload", async open=>{
      const p = await open("/blog/");
      await p.setViewport({width:375,height:812,isMobile:true});
      await p.waitForSelector('a[href^="/blog/"]');
      await p.click('a[href^="/blog/"]');
      await p.waitForFunction(()=>location.pathname.length>7);
      await p.goBack();
      await p.waitForSelector('a[href^="/blog/"]');
      assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth),true);
      await p.evaluate(async()=>{await navigator.serviceWorker.ready});
      await p.setOfflineMode(true);
      await p.reload();
      await p.waitForSelector('a[href^="/blog/"]');
    });
    for (const [name,fn] of cases) {
      if (process.argv[2] && !new RegExp(process.argv[2],"i").test(name)) continue;
      const contexts = new Set();
      const errors = [];
      async function open(route, intercept, existing) {
        const ctx = existing || await browser.createBrowserContext();
        contexts.add(ctx);
        const p = await ctx.newPage();
        p.setDefaultTimeout(12000);
        p.on("pageerror",err=>errors.push(err.name));
        await p.emulateMediaFeatures([{name:"prefers-reduced-motion",value:"reduce"}]);
        await p.evaluateOnNewDocument(()=>{
          const Native = window.RTCPeerConnection;
          window.RTCPeerConnection = class extends Native {
            constructor(config) {super({...config,iceServers:[],iceTransportPolicy:"all"});}
          };
        });
        await p.setRequestInterception(true);
        p.on("request", async req=>{
          try {
            const url = new URL(req.url());
            if (["data:","blob:"].includes(url.protocol)) return await req.continue();
            if (![origin,base].includes(url.origin)) return await req.abort();
            if (url.pathname==="/api/ice-servers") return await req.respond({status:200,
              headers:{"Access-Control-Allow-Origin":origin},contentType:"application/json",
              body:JSON.stringify({success:true,iceServers:[]})});
            if (intercept && req.method()!=="OPTIONS" && await intercept(req)) return;
            await req.continue();
          } catch { /* Pending requests can be aborted by navigation. */ }
        });
        await p.goto(origin+route,{waitUntil:"domcontentloaded"});
        return p;
      }
      try {
        await fn(open); assert.deepEqual(errors,[]);
        console.log("PASS",name);
      } catch (e) {
        console.error("FAIL",name,e.message.split("\n")[0],e.stack.split("\n").slice(-5),errors);
        process.exitCode=1;
      } finally { for(const c of contexts) await c.close(); }
    }
  } finally { await browser?.close(); server?.close(); await mf.dispose(); }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
