// Run with node --test offline-meet/server/host-daemon.test.cjs.
// All events are in memory. Importing the handlers must never listen on a port.
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { handleHttpRequest, handleConnection } = require("./host-daemon.cjs");

async function request(url, body) {
  const req = Object.assign(new EventEmitter(), { url, headers: {}, method: body === undefined ? "GET" : "POST" });
  const res = {
    setHeader() {},
    writeHead(code) { this.status = code; },
    end(json) { this.data = JSON.parse(json); },
  };
  const finished = handleHttpRequest(req, res);
  if (body !== undefined) {
    req.emit("data", JSON.stringify(body));
    req.emit("end");
  }
  await finished;
  return res;
}

function peer(roomCode, sessionId, hostKey) {
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    events: [],
    send(raw) { this.events.push(JSON.parse(raw)); },
    close() { this.readyState = 3; this.emit("close"); },
    last(type) { return this.events.filter((e) => e.type === type).at(-1); },
    push(type, payload) { this.emit("message", JSON.stringify({ type, payload })); },
  });
  const query = new URLSearchParams({ sessionId, identity: "Person " + sessionId });
  if (hostKey) query.set("hostKey", hostKey);
  handleConnection(ws, { url: "/ws/room/" + roomCode + "?" + query });
  ws.id = ws.last("ROOM_JOINED")?.payload.selfPublicId;
  return ws;
}

test("status by query and path agree on the roster and hand count", async () => {
  const host = peer("101010", "one", "testKey");
  const attendee = peer("101010", "two");
  attendee.push("HAND_RAISE", { raised: true });
  const path = await request("/api/room/status/101010");
  const query = await request("/api/room/status?room=101010");
  assert.equal(query.status, 200);
  assert.deepEqual(path.data, query.data);
  assert.equal(path.data.handsRaisedCount, 1);
  assert.equal(path.data.attendees.length, 2);
  attendee.close();
  assert.equal((await request("/api/room/status/101010")).data.handsRaisedCount, 0);
  host.close();
});

test("ad hoc presenter and attendee use the same public identifiers for roster and signals", async () => {
  const host = peer("202020", "teacher", "example");
  const attendee = peer("202020", "student");
  assert.ok(host.id && attendee.id);
  assert.notEqual(host.id, "teacher");
  assert.equal(attendee.last("ROOM_JOINED").payload.hostId, host.id);
  assert.equal(host.last("ROOM_JOINED").payload.selfPublicId, undefined);
  assert.deepEqual(attendee.last("ROOM_JOINED").payload.participants.map((p) => p.id), [host.id, attendee.id]);
  attendee.push("BROADCAST_STATUS", { isBroadcasting: true });
  assert.equal((await request("/api/room/status/202020")).data.isBroadcasting, false);
  host.push("SIGNAL", { targetId: attendee.id, signal: { type: "broadcast-started" } });
  assert.equal(attendee.last("SIGNAL").senderId, host.id);
  host.push("BROADCAST_STATUS", { isBroadcasting: true, broadcastType: "screen" });
  assert.equal((await request("/api/room/status/202020")).data.isBroadcasting, true);
  attendee.close();
  assert.equal(host.last("PEER_LEFT").payload.participantId, attendee.id);
  host.close();
});

test("delayed close from a replaced socket preserves the current participant", async () => {
  const old = peer("303030", "rejoining", "example");
  const next = peer("303030", "rejoining", "example");
  old.close();
  const state = (await request("/api/room/status/303030")).data;
  assert.equal(state.attendees.length, 1);
  assert.equal(state.attendees[0].id, next.id);
  assert.equal(state.attendees[0].isHost, true);
  next.close();
});

test("duplicate room creation is rejected and join preserves creation expiry", async () => {
  const created = await request("/api/room/create", { publicCode: "404040" });
  const duplicate = await request("/api/room/create", { publicCode: "404040" });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.data.hostKey, undefined);
  const joined = await request("/api/room/join", { roomCode: "404040" });
  assert.equal(joined.data.expiresAt, created.data.expiresAt);
  assert.equal(joined.data.participantCount, 0);
});

test("malformed request bodies are rejected before modifying registry", async () => {
  for (const body of [null, [], { publicCode: 1234 }, { type: "timed" }]) {
    assert.equal((await request("/api/room/create", body)).status, 400);
  }
  assert.equal((await request("/api/room/join", { roomCode: 42 })).status, 400);
});

test("only the requesting peer receives the heartbeat acknowledgement", () => {
  const a = peer("404045", "a", "example");
  const b = peer("404045", "b");
  a.push("HEARTBEAT", {});
  assert.equal(a.last("PONG")?.type,"PONG");
  assert.equal(b.last("PONG"),undefined);
  a.close();
  b.close();
});

test("a strict majority ends an offline room and closes its sockets once", async () => {
  const a = peer("505050", "a", "example");
  const b = peer("505050", "b");
  a.push("NUKE_VOTE_CAST", {});
  a.push("NUKE_VOTE_CAST", {});
  assert.equal(b.last("NUKE_VOTE_CAST")?.payload.votesCount, 1);
  assert.equal((await request("/api/room/status/505050")).status, 200);
  b.push("NUKE_VOTE_CAST", {});
  assert.equal(a.events.filter((e) => e.type === "ROOM_NUKED").length, 1);
  assert.equal(b.readyState, 3);
  assert.equal((await request("/api/room/status/505050")).status, 404);
});

test("60 connected peers match the REST roster, broadcast once, and release capacity", async () => {
  const code = "606060";
  const host = peer(code, "origin", "example");
  const students = Array.from({ length: 59 }, (_, i) => peer(code, "student-" + i));
  const status = async () => (await request("/api/room/status/" + code)).data;
  assert.equal((await status()).attendees.length, 60);
  assert.equal(new Set((await status()).attendees.map((p) => p.id)).size, 60);
  assert.equal((await request("/api/room/join", { roomCode: code })).status, 403);
  assert.equal(peer(code, "overflow").readyState, 3);
  host.push("MESSAGE_SENT", { messageId: "once", text: "Check in" });
  for (const student of students) {
    const received = student.events.filter((e) => e.type === "MESSAGE_BROADCAST");
    assert.equal(received.length, 1);
    assert.equal(received[0].payload.messageId, "once");
  }
  students.forEach((student) => student.close());
  assert.equal((await status()).attendees.length, 1);
  assert.equal((await request("/api/room/join", { roomCode: code })).data.participantCount, 1);
  host.close();
});

test("rejoining within five minutes preserves the original expiry and never extends it", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const code = "707070";
  const host = peer(code, "teacher", "demo");
  t.mock.timers.tick(116 * 60000);
  host.close();
  t.mock.timers.tick(3 * 60000);
  const replacement = peer(code, "teacher", "demo");
  assert.ok(replacement.id);
  t.mock.timers.tick(60000);
  assert.equal(replacement.readyState, 3);
  assert.equal(replacement.last("ROOM_EXPIRED")?.type, "ROOM_EXPIRED");
  assert.equal((await request("/api/room/status/" + code)).status, 404);
});
