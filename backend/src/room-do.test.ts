import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomDO } from "./room-do";

// Vite 5 does not recognize the Node 22+ sqlite builtin.
const sqlite: typeof import("node:sqlite") = createRequire(import.meta.url)("node:sqlite");

class TestSocket {
  events: any[] = [];
  tags: string[] = [];
  closed = false;
  send(frame: string) {
    if (this.closed) throw new Error("Socket closed");
    this.events.push(JSON.parse(frame));
  }
  close() { this.closed = true; }
  last(type: string) { return this.events.filter(e => e.type === type).at(-1); }
}

// Exercise the production SQL, handlers and WebSocket frames without opening a network port.
// Only the Workers upgrade/hibernation API and alarm scheduling are simulated.
describe("RoomDO with SQLite", () => {
  let db: DatabaseSync;
  let state: DurableObjectState;
  let sockets: TestSocket[];
  let room: RoomDO;
  let alarmAt: number | undefined;
  const expiry = () => new Date(Date.now() + 900_000).toISOString();
  const post = (path: string, body: object = {}) => room.fetch(new Request("https://room/internal-" + path, {
    method: "POST", body: JSON.stringify(body),
  }));
  const create = (type = "timed", expiresAt = expiry()) => post("create", {
    type, internalRoomId: "first", publicCode: "ABC12345", visibility: "private",
    salt: "00112233", hostKey: "fixture-host", expiresAt,
  });
  const upgrade = (sessionId: string, hostKey = "", identity = sessionId) => {
    const params = new URLSearchParams({ sessionId, hostKey, identity });
    return room.fetch(new Request("https://room/ws/room/ABC12345?" + params, {
      headers: { Upgrade: "websocket" },
    }));
  };
  const join = async (session: string, hostKey?: string, identity?: string) => {
    expect((await upgrade(session, hostKey, identity)).status).toBe(101);
    return sockets.at(-1)!;
  };
  const send = (socket: TestSocket, type: string, payload: object = {}) =>
    room.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ type, payload }));
  const disconnect = (socket: TestSocket) => {
    socket.close();
    room.webSocketClose(socket as unknown as WebSocket, 1000, "Clean Close", true);
  };
  const advance = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    if (alarmAt !== undefined && alarmAt <= Date.now()) {
      alarmAt = undefined;
      await room.alarm();
    }
  };
  const row = (sql: string) => db.prepare(sql).get();
  const message = (id: number) => ({ messageId: String(id), nonce: "ab".repeat(12), ciphertext: "cd".repeat(18) });

  beforeEach(() => {
    vi.useFakeTimers();
    alarmAt = undefined;
    sockets = [];
    db = new sqlite.DatabaseSync(":memory:");
    state = {
      storage: {
        sql: { exec: (sql: string, ...args: string[]) => db.prepare(sql).all(...args) },
        setAlarm: async (date: number) => { alarmAt = date; },
        deleteAlarm: async () => { alarmAt = undefined; },
      },
      getTags: (ws: TestSocket) => ws.tags,
      getWebSockets: (tag?: string) => sockets.filter(ws => !ws.closed && (!tag || ws.tags.includes(tag))),
      acceptWebSocket: (socket: TestSocket, tags: string[]) => {
        socket.tags = tags;
        sockets.push(socket);
      },
    } as unknown as DurableObjectState;
    vi.stubGlobal("WebSocketPair", class {
      0 = new TestSocket();
      1 = new TestSocket();
    });
    // Node's native Response rejects the 101 upgrade status supported by Workers.
    vi.stubGlobal("Response", class extends Response {
      private readonly upgrade: boolean;
      constructor(body: BodyInit | null, init: ResponseInit = {}) {
        super(body, init.status === 101 ? { status: 200 } : init);
        this.upgrade = init.status === 101;
      }
      get status() { return this.upgrade ? 101 : super.status; }
    });
    room = new RoomDO(state, {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    db.close();
  });

  it("only cancels the same unpublished room and never one already joined", async () => {
    await create();
    const cancel = (internalRoomId: string) => post("cancel-create",{internalRoomId});
    expect((await cancel("old")).status).toBe(409);
    expect((await cancel("first")).status).toBe(200);
    expect((await post("check-join")).status).toBe(404);
    await create();
    await join("member");
    expect((await cancel("first")).status).toBe(409);
    expect((await post("check-join")).status).toBe(200);
  });

  it("preserves the active room and history on duplicate creation", async () => {
    await create();
    send(await join("one"), "MESSAGE_SENT", message(1));
    expect((await create("meet")).status).toBe(409);
    expect(row("SELECT room_type FROM room")?.room_type).toBe("timed");
    expect(row("SELECT count(*) AS n FROM messages")?.n).toBe(1);
  });

  it("rejects a host sync with inconsistent ownership and preserves the original expiry", async () => {
    await create("meet");
    const original = alarmAt;
    const response = await post("sync", { type: "meet", hostKey: "other", hostId: "new" });
    expect(response.status).toBe(403);
    expect(row("SELECT host_id FROM room")?.host_id).toBeNull();
    expect(alarmAt).toBe(original);
  });

  it("normalizes offline millisecond deadlines, creates one salt, and keeps sync idempotent", async () => {
    const meeting = { roomCode: "ABC12345", type: "meet", hostKey: "fixture-host", expiresAt: Date.now() + 300_000 };
    const data: any = await (await post("sync", meeting)).json();
    expect(data.expiresAt).toBe(new Date(meeting.expiresAt).toISOString());
    expect(data.salt).toMatch(/^[0-9a-f]{16}$/);
    const second = await post("sync", { ...meeting, expiresAt: Date.now() + 600_000 });
    expect(await second.json()).toEqual(data);
    expect(alarmAt).toBe(meeting.expiresAt);
    expect(row("SELECT count(*) AS n FROM room")?.n).toBe(1);
  });

  it("does not provision a new room on a reconnect after expiry", async () => {
    await create("meet", new Date(Date.now() + 1000).toISOString());
    await advance(1000);
    expect((await upgrade("host", "fixture-host")).status).toBe(404);
    expect((await post("check-join")).status).toBe(404);
  });

  it("exposes the active host's public ID consistently on join, sync, and host changes", async () => {
    await create("meet");
    const host = await join("private-a", "fixture-host");
    const student = await join("private-b");
    const check: any = await (await post("check-join")).json();
    const sync: any = await (await post("sync", { type: "meet", hostKey: "fixture-host", hostId: "private-a" })).json();
    expect(check.hostId).toBe(host.tags[1]);
    expect(sync.hostId).toBe(host.tags[1]);
    const replacement = await join("private-c", "fixture-host");
    expect(student.last("HOST_CHANGED").payload.hostId).toBe(replacement.tags[1]);
    expect(student.last("ROOM_JOINED").payload.hostId).toBe(replacement.tags[1]);
  });

  it("sends a consistent roster during rapid joins and deduplicates identities", async () => {
    await create();
    const first = await join("one", "", "Panda");
    const second = await join("two", "", " panda ");
    await advance(201);
    for (const peer of [first, second]) {
      const roster = peer.last("ROOM_JOINED").payload.participants;
      expect(roster.map((p: any) => p.identity)).toEqual(["Panda", "panda #2"]);
      expect(roster.every((p: any) => p.isActive && typeof p.joinedAt === "number")).toBe(true);
    }
  });

  it("replays the newest 50 timed messages in stable order, with no duplicate inserts or broadcasts", async () => {
    await create();
    const sender = await join("sender");
    for (let i = 0; i < 65; i++) send(sender, "MESSAGE_SENT", message(i));
    send(sender, "MESSAGE_SENT", message(64));
    expect(sender.events.filter(e => e.type === "MESSAGE_BROADCAST")).toHaveLength(65);
    expect(row("SELECT COUNT(*) AS n FROM messages")?.n).toBe(65);
    const reader = await join("reader");
    await advance(201);
    const history = reader.last("HISTORY").payload;
    expect(history.map((m: any) => m.messageId)).toEqual(Array.from({ length: 50 }, (_, i) => String(i + 15)));
    expect(history[49]).toMatchObject({ ...message(64), senderId: sender.tags[1] });
  });

  it.each([["timed", 50], ["p2p", 12], ["meet", 60]] as const)(
    "enforces %s capacity at concurrent WebSocket admission, with room for a reconnect", async (type, capacity) => {
      await create(type);
      const results = await Promise.all(Array.from({ length: capacity + 1 }, (_, i) => upgrade(String(i))));
      expect(results.filter(r => r.status === 101)).toHaveLength(capacity);
      expect(results.filter(r => r.status === 403)).toHaveLength(1);
      for (const [sessionId, alreadyActive] of [["0", true], ["new", false]] as const) {
        const check = await room.fetch(new Request("https://room/internal-check-join", {
          method: "POST", headers: { "X-Session-ID": sessionId },
        }));
        expect(await check.json()).toMatchObject({ alreadyActive, participantCount: capacity });
      }
      expect((await upgrade("0")).status).toBe(101);
      expect(row("SELECT COUNT(*) AS n FROM participants WHERE is_active=1")?.n).toBe(capacity);
    });

  it("ignores late messages and close callbacks from a superseded connection", async () => {
    await create();
    const first = await join("one");
    const replacement = await join("one");
    send(first, "MESSAGE_SENT", message(1));
    disconnect(first);
    await advance(10_000);
    expect(row("SELECT COUNT(*) AS n FROM participants WHERE is_active=1")?.n).toBe(1);
    expect(row("SELECT COUNT(*) AS n FROM messages")?.n).toBe(0);
    send(replacement, "HEARTBEAT");
    expect(replacement.last("PONG")).toBeDefined();
  });

  it("cancels queued disconnect cleanup across brief reconnects and hibernation", async () => {
    await create();
    const first = await join("one");
    const peer = await join("two");
    disconnect(first);
    await advance(7000);
    const second = await join("one");
    expect(second.tags[1]).toBe(first.tags[1]);
    disconnect(second);
    const disconnectedAt = Date.now();
    expect(alarmAt).toBe(disconnectedAt + 10_000);
    // clearAllTimers also resets the fake system clock. Hibernation retains wall time.
    vi.clearAllTimers();
    vi.setSystemTime(disconnectedAt);
    room = new RoomDO(state, {});
    await advance(3000);
    expect(peer.last("PEER_LEFT")).toBeUndefined();
    await advance(7000);
    expect(peer.last("PEER_LEFT").payload.participantId).toBe(second.tags[1]);
    expect(row("SELECT COUNT(*) AS n FROM participants")?.n).toBe(1);
  });

  it("uses public IDs for REST departures and prevents late heartbeats from reversing leave", async () => {
    await create();
    const a = await join("a");
    const b = await join("b");
    await post("leave", { sessionId: "a" });
    send(a, "HEARTBEAT");
    await advance(10_000);
    expect(b.last("PEER_LEFT").senderId).toBe(a.tags[1]);
    expect(a.closed).toBe(true);
  });

  it("updates the vote tally as members join or leave and nukes exactly on a strict majority", async () => {
    await create();
    const a = await join("a");
    const b = await join("b");
    await join("c");
    send(a, "NUKE_VOTE_CAST");
    send(a, "NUKE_VOTE_CAST");
    const d = await join("d");
    expect(d.last("NUKE_VOTE_CAST").payload).toMatchObject({ votesCount: 1, neededVotes: 3 });
    send(b, "NUKE_VOTE_CAST");
    expect(a.last("ROOM_NUKED")).toBeUndefined();
    disconnect(d);
    await advance(10_000);
    expect(a.last("ROOM_NUKED")).toBeDefined();
    expect(a.closed).toBe(true);
    expect(alarmAt).toBeUndefined();
    expect(row("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'")?.n).toBe(0);
    expect(() => disconnect(b)).not.toThrow();
  });

  it("removes departed votes from the count and ignores duplicate close notifications", async () => {
    await create();
    const first = await join("one");
    const peer = await join("two");
    await join("three");
    send(first, "NUKE_VOTE_CAST");
    disconnect(first);
    disconnect(first);
    await advance(10_000);
    expect(peer.last("NUKE_VOTE_CAST").payload).toMatchObject({ votesCount: 0, neededVotes: 2 });
    expect(peer.events.filter(e => e.type === "PEER_LEFT")).toHaveLength(1);
    expect(row("SELECT COUNT(*) AS n FROM nuke_votes")?.n).toBe(0);
  });

  it("cleans staggered departures in order and defers deletion until grace expires", async () => {
    await create();
    const a = await join("first");
    const b = await join("second");
    const c = await join("third");
    disconnect(a);
    await advance(4000);
    disconnect(b);
    await advance(6000);
    expect(c.last("PEER_LEFT").senderId).toBe(a.tags[1]);
    expect(row("SELECT COUNT(*) AS n FROM participants")?.n).toBe(2);
    await advance(4000);
    expect(c.last("PEER_LEFT").senderId).toBe(b.tags[1]);
    expect(row("SELECT COUNT(*) AS n FROM participants")?.n).toBe(1);
    disconnect(c);
    await advance(10_000);
    expect(alarmAt).toBe(Date.now() + 300_000);
    room = new RoomDO(state, {});
    await advance(299_999);
    expect((await post("check-join")).status).toBe(200);
    await advance(1);
    expect((await post("check-join")).status).toBe(404);
  });

  it("rejects malformed text payloads and enforces byte limits for multibyte messages", async () => {
    await create();
    const first = await join("one");
    const peer = await join("two");
    send(first, "MESSAGE_SENT", { messageId: "bad", text: "wrong channel" });
    send(first, "MESSAGE_SENT", { ...message(1), ciphertext: {} });
    expect(row("SELECT COUNT(*) AS n FROM messages")?.n).toBe(0);
    expect(peer.last("MESSAGE_BROADCAST")).toBeUndefined();
    send(first, "MESSAGE_SENT", { ...message(2), ciphertext: "🍐".repeat(17_000) });
    expect(first.closed).toBe(true);
  });

  it("caps the empty grace period at the original expiry", async () => {
    await create("timed", new Date(Date.now() + 25_000).toISOString());
    const original = alarmAt;
    disconnect(await join("one"));
    await advance(10_000);
    expect(alarmAt).toBe(original);
    await advance(15_000);
    expect((await post("check-join")).status).toBe(404);
  });

  it("restores the original deadline on rejoin, ignoring stale alarm deliveries", async () => {
    await create();
    const original = alarmAt!;
    disconnect(await join("one"));
    await advance(10_000);
    const grace = alarmAt!;
    expect(grace).toBeLessThan(original);
    const next = await join("other");
    expect(alarmAt).toBe(original);
    vi.setSystemTime(grace);
    await room.alarm();
    expect(next.closed).toBe(false);
    expect(alarmAt).toBe(original);
  });

  it("blocks expired joins before the alarm callback runs", async () => {
    await create();
    vi.setSystemTime(alarmAt!);
    expect((await post("check-join")).status).toBe(404);
    expect((await upgrade("late")).status).toBe(404);
  });

  it("routes signals only to the intended public peer, with no P2P history stored", async () => {
    await create("p2p");
    const sender = await join("one");
    const recipient = await join("two");
    const observer = await join("three");
    const signal = { type: "reconnect-request" };
    send(sender, "SIGNAL", { targetId: recipient.tags[1], signal });
    send(sender, "MESSAGE_SENT", message(9));
    expect(recipient.last("SIGNAL")).toMatchObject({ senderId: sender.tags[1], payload: { signal } });
    expect(observer.last("SIGNAL")).toBeUndefined();
    expect(row("SELECT COUNT(*) AS n FROM messages")?.n).toBe(0);
  });
});
