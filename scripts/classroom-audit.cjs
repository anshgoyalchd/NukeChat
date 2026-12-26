// Disposable, local-only Worker. No deployed room, external clients or media tracks.
// Run from the repository root with node scripts/classroom-audit.cjs.
const assert = require("node:assert/strict");
const { setTimeout: sleep } = require("node:timers/promises");
const WebSocket = require("ws");
const { localWorker } = require("./local-worker.cjs");
const { generateAvatar } = require("../shared/identities.ts");

async function until(predicate, step, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for " + step);
    await sleep(20);
  }
}

async function audit() {
  const worker = localWorker();
  const sockets = [];
  try {
    const origin = (await worker.ready).origin;
    assert.equal(new URL(origin).hostname, "127.0.0.1");
    async function create() {
      const result = await worker.dispatchFetch(origin + "/api/room/create", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "meet" }),
      });
      assert.equal(result.status, 200);
      const room = await result.json();
      assert.ok(room.success && room.roomCode && room.hostKey);
      return room;
    }

    // Use a single loopback address and the same public HTTP and WebSocket
    // routes as a browser. No direct namespace calls or rate-limit overrides.
    const room = await create();
    const check = (sessionId = "observer") => fetch(origin + "/api/room/join", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Session-ID": sessionId },
      body: JSON.stringify({ roomCode: room.roomCode }),
    });
    let lookups = 0;
    async function connect(index) {
      const sessionId = "fixture-" + index;
      const eligibility = await check(sessionId);
      assert.equal(eligibility.status, 200, "HTTP join for participant " + index + " returned " + eligibility.status);
      const details = await eligibility.json();
      assert.equal(details.internalRoomId,room.internalRoomId);
      assert.equal(details.type,"meet");
      lookups++;
      const identity = index === 0 ? "Teacher" : "Student " + index;
      const params = new URLSearchParams({ sessionId, identity, avatar: generateAvatar(identity) });
      if (index === 0) params.set("hostKey", room.hostKey);
      const ws = new WebSocket(origin.replace(/^http/, "ws") + "/ws/room/" + room.roomCode + "?" + params,
        { handshakeTimeout: 10000 });
      sockets.push(ws);
      const peer = {
        questions: [], signals: [], closed: false,
        send(type, payload = {}) { ws.send(JSON.stringify({ type, payload })); },
      };
      ws.addEventListener("close", () => { peer.closed = true; });
      ws.addEventListener("message", event => {
        const { type, payload, senderId } = JSON.parse(event.data);
        if (type === "ROOM_JOINED" || type === "PEER_LEFT") {
          peer.roster = payload.participants;
          if (payload.selfPublicId) peer.id = payload.selfPublicId;
          if (payload.hostId) peer.host = payload.hostId;
        } else if (type === "MESSAGE_BROADCAST") peer.questions.push({ senderId, ...payload });
        else if (type === "SIGNAL") peer.signals.push({ senderId, ...payload });
        else if (type === "NUKE_VOTE_CAST") peer.votes = payload;
        else if (type === "ROOM_NUKED") peer.nuked = true;
        else if (type === "PONG") peer.pong = true;
      });
      await new Promise((resolve,reject) => {
        ws.once("open",resolve);
        ws.on("error",reject);
      });
      peer.send("HEARTBEAT");
      return peer;
    }
    const started = Date.now();
    const teacher = await connect(0);
    const students = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => connect(i + 1)));
    const rejected = students.filter(s=>s.status==="rejected");
    console.log("Worker, one IP: %d/51 HTTP joins, %d/51 socket upgrades",lookups,51-rejected.length);
    if (rejected.length) throw rejected[0].reason;
    const peers = [teacher, ...students.map(s=>s.value)];
    await until(() => peers.every(p => p.id && p.roster?.length === 51 && p.votes?.neededVotes === 26), "rosters");
    const ids = new Set(peers.map(peer => peer.id));
    assert.equal(ids.size, 51);
    for (const entry of teacher.roster) assert.equal(entry.avatar, generateAvatar(entry.identity));
    for (const peer of peers) {
      assert.deepEqual(new Set(peer.roster.map(p => p.id)), ids);
      assert.equal(peer.host, peers[0].id);
    }
    assert.equal((await (await check()).json()).participantCount, 51);
    console.log("Worker: 51 distinct peers agree on roster, host and threshold after %d ms", Date.now() - started);

    const signal = { type: "reconnect-request" };
    peers[1].send("SIGNAL", { targetId: peers[0].id, signal });
    const text = "Could you repeat the last example?";
    peers[1].send("MESSAGE_SENT", { messageId: "question-1", text });
    await until(() => peers.every((p, i) => i === 1 || p.questions.length), "question fan-out");
    for (const [i, peer] of peers.entries()) {
      assert.deepEqual(peer.signals, i === 0 ? [{ signal, senderId: peers[1].id }] : []);
      assert.deepEqual(peer.questions, i === 1 ? [] : [{ senderId: peers[1].id, messageId: "question-1", text }]);
    }

    const previous = peers[50];
    previous.send("ROOM_LEFT");
    await until(() => previous.closed, "leave");
    assert.equal((await (await check()).json()).participantCount, 50);
    peers[50] = await connect(50);
    await until(() => peers[50].roster?.length === 51, "reconnect");
    assert.equal(peers[50].id, previous.id);
    assert.equal((await (await check()).json()).participantCount, 51);
    console.log("Worker: 1 targeted signal, 50 unique deliveries, no self-echo; 51 -> 50 -> 51 reconnect");

    // A short Wi-Fi outage can cause all browsers to retry before the old
    // connections time out. Replacements must preserve every seat and identity.
    const original = peers.slice();
    await until(() => original.every(p => p.pong), "initial heartbeat");
    const replacements = await Promise.all(original.map((_, index) => connect(index)));
    await until(() => original.every(p => p.closed), "previous connections closing");
    await until(() => replacements.every(p => p.id && p.roster?.length === 51), "whole class reconnect");
    for (const [index, replacement] of replacements.entries()) {
      assert.equal(replacement.id, original[index].id);
      assert.deepEqual(new Set(replacement.roster.map(p => p.id)), ids);
      assert.equal(replacement.host, teacher.id);
      peers[index] = replacement;
    }
    assert.equal((await (await check()).json()).participantCount, 51);
    assert.ok(Date.now() - started < 60000, "Reconnect must fit in the initial rate window");
    console.log("Worker: all 51 reconnected from one IP in the same minute, no duplicate seats");

    // Confirm bidirectional traffic after the full reconnect.
    await until(() => peers.every(p => p.pong), "51 heartbeat replies");
    for (const peer of peers.slice(0, 25)) peer.send("NUKE_VOTE_CAST");
    peers[0].send("NUKE_VOTE_CAST");
    await until(() => peers.every(p => p.votes.votesCount === 25), "strict minority");
    assert.ok(peers.every(p => !p.nuked && !p.closed));
    peers[25].send("NUKE_VOTE_CAST");
    await until(() => peers.every(p => p.nuked && p.closed), "majority shutdown").catch(async error => {
      console.error("Shutdown counts", {
        sawMajority: peers.filter(p => p.votes.votesCount === 26).length,
        nuked: peers.filter(p => p.nuked).length,
        closed: peers.filter(p => p.closed).length,
        closedIndices: peers.flatMap((p, i) => p.closed ? [i] : []),
        lookupStatus: (await check()).status,
      });
      throw error;
    });
    assert.equal((await check()).status, 404);
    console.log("Worker: 25 unique votes kept room live, 26 nuked it for all 51 clients, lookup returned 404");
  } finally {
    for (const socket of sockets) {
      try { socket.terminate(); } catch { /* already closed */ }
    }
    // Allow Miniflare's HTTP proxy to finish the client half of the closing handshake.
    await sleep(250);
    await worker.dispose();
  }
}

audit().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
