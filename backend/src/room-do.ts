import { WsEnvelope, WsEventType } from "../../shared/types";
import { roomCapacity, votesRequired } from "./room-policy";

const RECONNECT_MS = 10_000;
const EMPTY_GRACE_MS = 5 * 60_000;

function expiryTime(value: string | number): number {
  // Older offline syncs stored epoch milliseconds in the TEXT column.
  return /^\d+$/.test(String(value)) ? Number(value) : Date.parse(String(value));
}

function failure(status: number, error: string) {
  return Response.json({ success: false, error }, { status });
}

export class RoomDO implements DurableObject {
  private state: DurableObjectState;
  private env: any;
  private db: SqlStorage;
  private schemaReady = false;

  constructor(state: DurableObjectState, env: any) {
    this.state = state;
    this.env = env;
    this.db = state.storage.sql;
    this.initializeDb();
  }

  private initializeDb() {
    if (this.schemaReady) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS room (
        room_id TEXT PRIMARY KEY,
        public_code TEXT UNIQUE,
        room_type TEXT NOT NULL,
        visibility TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at TEXT NOT NULL,
        state TEXT NOT NULL,
        salt TEXT NOT NULL,
        host_id TEXT,
        host_key TEXT,
        empty_until INTEGER
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS participants (
        participant_id TEXT PRIMARY KEY,
        public_id TEXT UNIQUE NOT NULL,
        connection_id TEXT,
        identity_name TEXT NOT NULL,
        avatar_svg TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        is_active INTEGER DEFAULT 1
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT PRIMARY KEY,
        sender_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        nonce TEXT NOT NULL,
        ciphertext TEXT NOT NULL
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS nuke_votes (
        participant_id TEXT PRIMARY KEY,
        voted_at INTEGER NOT NULL
      );
    `);

    // Migrate older rooms once on initialization. Avoid throwing duplicate-column
    // errors on every request and allow unexpected schema failures to surface.
    const roomCols = new Set(Array.from(this.db.exec("PRAGMA table_info(room)"), c => c.name));
    if (!roomCols.has("host_id")) this.db.exec("ALTER TABLE room ADD COLUMN host_id TEXT");
    if (!roomCols.has("host_key")) this.db.exec("ALTER TABLE room ADD COLUMN host_key TEXT");
    if (!roomCols.has("empty_until")) this.db.exec("ALTER TABLE room ADD COLUMN empty_until INTEGER");
    const peerCols = new Set(Array.from(this.db.exec("PRAGMA table_info(participants)"), c => c.name));
    if (!peerCols.has("public_id")) this.db.exec("ALTER TABLE participants ADD COLUMN public_id TEXT");
    if (!peerCols.has("connection_id")) this.db.exec("ALTER TABLE participants ADD COLUMN connection_id TEXT");
    for (const p of Array.from(this.db.exec("SELECT participant_id FROM participants WHERE public_id IS NULL"))) {
      this.db.exec("UPDATE participants SET public_id = ? WHERE participant_id = ?", crypto.randomUUID(), p.participant_id);
    }
    this.schemaReady = true;
  }

  private getRoom(): any {
    if (!this.schemaReady) return null;
    return Array.from(this.db.exec("SELECT * FROM room LIMIT 1"))[0];
  }

  private isLive(room: any) {
    return room?.state === "ACTIVE" && expiryTime(room.expires_at) > Date.now()
      && (room.empty_until == null || room.empty_until > Date.now());
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const data: any = request.method === "POST" ? await request.json().catch(() => ({})) : {};
    this.initializeDb();
    const room = this.getRoom();

    if (path === "/internal-create" || path === "/internal-sync") {
      const sync = path === "/internal-sync";
      if (room) {
        if (!sync) return failure(409, "Room code already in use");
        if (!this.isLive(room)) return failure(404, "Room is inactive");
        if (room.room_type !== "meet" || data.type !== "meet") return failure(409, "Room type conflict");
        if (!room.host_key || room.host_key !== data.hostKey) return failure(403, "Invalid room host");
        // Repeated sync is idempotent. Host ownership is bound when its socket connects.
        return Response.json({
          success: true,
          internalRoomId: room.room_id,
          expiresAt: new Date(expiryTime(room.expires_at)).toISOString(),
          salt: room.salt,
          hostId: this.getPublicIdForSession(room.host_id),
        });
      }

      const deadline = expiryTime(data.expiresAt);
      if (!Number.isFinite(deadline) || deadline <= Date.now()) return failure(400, "Invalid room expiry");
      const expiresAt = new Date(deadline).toISOString();
      const internalRoomId = sync ? crypto.randomUUID() : data.internalRoomId;
      const salt = data.salt || Array.from(crypto.getRandomValues(new Uint8Array(8)),
        byte => byte.toString(16).padStart(2, "0")).join("");
      this.db.exec(
        `INSERT INTO room (room_id, public_code, room_type, visibility, created_at, expires_at, state, salt, host_key)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
        internalRoomId,
        sync ? data.roomCode : data.publicCode,
        data.type,
        sync ? "private" : data.visibility,
        Date.now(),
        expiresAt,
        salt,
        data.hostKey || null
      );
      await this.state.storage.setAlarm(deadline);
      return Response.json({ success: true, internalRoomId, expiresAt, salt, hostId: null });
    }

    if (path === "/internal-cancel-create") {
      // Compensate only an unused creation. A new incarnation or a room with
      // a previous or current participant must survive a late registration error.
      if (!room || room.room_id !== data.internalRoomId || room.host_id ||
          Array.from(this.db.exec("SELECT 1 FROM participants LIMIT 1")).length) {
        return failure(409, "Room changed");
      }
      this.db.exec("DELETE FROM room WHERE room_id = ?", data.internalRoomId);
      await this.state.storage.deleteAlarm();
      return Response.json({ success: true });
    }

    if (path === "/internal-check-join") {
      if (!this.isLive(room)) return failure(404, "Room not found or inactive");
      const sessionId = request.headers.get("X-Session-ID");
      return Response.json({
        success: true,
        internalRoomId: room.room_id,
        type: room.room_type,
        visibility: room.visibility,
        expiresAt: new Date(expiryTime(room.expires_at)).toISOString(),
        participantCount: this.getActiveCount(),
        alreadyActive: this.getPublicIdForSession(sessionId) !== null,
        salt: room.salt,
        hostId: this.getPublicIdForSession(room.host_id),
      });
    }

    if (path === "/internal-leave") {
      if (data.sessionId && room) {
        await this.handleParticipantDisconnect(data.sessionId);
      }
      return Response.json({ success: true });
    }

    if (request.headers.get("Upgrade") === "websocket") {
      const sessionId = url.searchParams.get("sessionId");
      const identity = url.searchParams.get("identity") || "Anonymous";
      const avatar = url.searchParams.get("avatar") || "";
      if (!sessionId || new TextEncoder().encode(sessionId).length > 256) {
        return failure(400, "Invalid session ID");
      }
      if (!this.isLive(room)) return failure(404, "Room not found or inactive");

      // Preflight can race with other joins. Count and admit in the same synchronous turn.
      const [previous] = Array.from(this.db.exec(
        "SELECT public_id, is_active FROM participants WHERE participant_id = ?", sessionId
      ));
      const capacity = roomCapacity(room.room_type, this.env);
      if (!previous?.is_active && this.getActiveCount() >= capacity) {
        return failure(403, `This room is full (${capacity} max).`);
      }

      const providedHostKey = url.searchParams.get("hostKey");
      const claimHost = (providedHostKey && providedHostKey === room.host_key) ||
        (!room.host_id && room.room_type !== "meet");
      const currentHostId = claimHost ? sessionId : room.host_id;

      // Check duplicate identity inside the room (case-insensitive deduplication)
      const existingCursor = this.db.exec(
        "SELECT identity_name FROM participants WHERE is_active = 1 AND participant_id != ?",
        sessionId
      );
      const existingNames = new Set(
        Array.from(existingCursor).map((row: any) => ((row.identity_name || "").trim().toLowerCase()))
      );

      let finalIdentity = (identity || "").trim() || "Anonymous";
      if (existingNames.has(finalIdentity.toLowerCase())) {
        let counter = 2;
        while (existingNames.has(`${finalIdentity.toLowerCase()} #${counter}`)) {
          counter++;
        }
        finalIdentity = `${finalIdentity} #${counter}`;
      }

      // Preserve the public peer ID through a brief reconnect. A separate connection
      // generation keeps delayed frames and closes from affecting a replacement socket.
      const publicId = previous?.public_id as string || crypto.randomUUID();
      const connectionId = crypto.randomUUID();
      const joinedAt = Date.now();
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.state.acceptWebSocket(server, [sessionId, publicId, connectionId]);
      this.db.exec(
        `INSERT OR REPLACE INTO participants
          (participant_id, public_id, connection_id, identity_name, avatar_svg, joined_at, last_seen_at, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
        sessionId, publicId, connectionId, finalIdentity, avatar, joinedAt, joinedAt
      );
      this.db.exec("UPDATE room SET host_id = ?, empty_until = NULL", currentHostId);
      if (previous) this.closeSessionSockets(sessionId, "Session Replaced", connectionId);
      const hostId = this.getPublicIdForSession(currentHostId);
      if (claimHost && room.host_id && room.host_id !== sessionId) {
        this.broadcast({ type: "HOST_CHANGED", senderId: "server", timestamp: joinedAt, payload: { hostId } });
      }

      // Queue the snapshot on the accepted socket before another join or message
      // can overtake it. A delayed snapshot would overwrite a newer roster.
      const reconnectingIds = room.room_type === "p2p"
        ? Array.from(this.db.exec("SELECT public_id FROM participants WHERE is_active = 0"), p => p.public_id)
        : undefined;
      const joined = {
        type: WsEventType.ROOM_JOINED, senderId: publicId, timestamp: joinedAt,
        payload: { identity: finalIdentity, avatar, joinedAt, participants: this.getActiveParticipants(), hostId, reconnectingIds },
      };
      server.send(JSON.stringify({ ...joined, payload: { ...joined.payload, selfPublicId: publicId } }));
      if (room.room_type === "timed") {
        const history = Array.from(this.db.exec(
          `SELECT message_id AS messageId, sender_id AS senderId, timestamp, nonce, ciphertext
           FROM messages ORDER BY timestamp DESC, rowid DESC LIMIT 50`
        )).reverse();
        server.send(JSON.stringify({ type: "HISTORY", senderId: "server", timestamp: joinedAt, payload: history }));
      }
      this.broadcast(joined, sessionId);
      this.publishVotes("server", false);
      if (previous || room.empty_until != null) await this.scheduleAlarm();
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not found", { status: 404 });
  }

  private closeSessionSockets(sessionId: string, reason: string, exceptId?: string) {
    for (const socket of this.state.getWebSockets(sessionId)) {
      const tags = this.state.getTags(socket);
      if (tags[0] === sessionId && (!exceptId || tags[2] !== exceptId)) {
        try { socket.close(1000, reason); } catch { /* Already closed. */ }
      }
    }
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string" || !this.schemaReady) return;
    if (message.length > 65_536 || new TextEncoder().encode(message).length > 65_536) {
      ws.close(1009, "Message too large");
      return;
    }
    let envelope: WsEnvelope;
    try {
      envelope = JSON.parse(message);
    } catch {
      return;
    }
    if (typeof envelope?.type !== "string") return;
    const [sessionId, , connectionId] = this.state.getTags(ws);
    const [peer] = Array.from(this.db.exec(
      "SELECT public_id, connection_id FROM participants WHERE participant_id = ? AND is_active = 1",
      sessionId
    ));
    if (!peer || peer.connection_id !== (connectionId ?? null)) return;
    const room = this.getRoom();
    if (!this.isLive(room)) {
      if (room) this.destroyRoom("expired");
      return;
    }

    const publicId = peer.public_id as string;
    const timestamp = Date.now();
    this.db.exec("UPDATE participants SET last_seen_at = ? WHERE participant_id = ?", timestamp, sessionId);
    const payload = envelope.payload;
    switch (envelope.type) {
      case WsEventType.MESSAGE_SENT: {
        if (typeof payload?.messageId !== "string" || !payload.messageId) return;
        if (room.room_type === "meet") {
          if (typeof payload.text !== "string") return;
          this.broadcast({ type: WsEventType.MESSAGE_BROADCAST, senderId: publicId, timestamp, payload }, sessionId);
          break;
        }
        if (room.room_type !== "timed" || typeof payload.nonce !== "string" ||
            !payload.nonce || typeof payload.ciphertext !== "string" || !payload.ciphertext) return;
        const inserted = Array.from(this.db.exec(
          `INSERT INTO messages (message_id, sender_id, timestamp, nonce, ciphertext) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(message_id) DO NOTHING RETURNING message_id`,
          payload.messageId, publicId, timestamp, payload.nonce, payload.ciphertext
        ));
        if (inserted.length === 0) return;
        this.broadcast({
          type: WsEventType.MESSAGE_BROADCAST, senderId: publicId, timestamp,
          payload: { messageId: payload.messageId, nonce: payload.nonce, ciphertext: payload.ciphertext },
        });
        break;
      }

      case WsEventType.SIGNAL: {
        if (typeof payload?.targetId !== "string" || !payload.signal) return;
        this.forwardToPublicId(payload.targetId, {
          type: WsEventType.SIGNAL, senderId: publicId, timestamp, payload: { signal: payload.signal },
        });
        break;
      }

      case WsEventType.NUKE_VOTE_CAST:
        this.db.exec("INSERT OR REPLACE INTO nuke_votes (participant_id, voted_at) VALUES (?, ?)", sessionId, timestamp);
        this.publishVotes(publicId, true);
        break;

      case WsEventType.ROOM_LEFT:
        return this.handleParticipantDisconnect(sessionId, connectionId);

      case WsEventType.HEARTBEAT:
        ws.send(JSON.stringify({ type: "PONG", senderId: "server", timestamp, payload: {} }));
        break;
    }
  }

  private publishVotes(senderId: string, resolve: boolean) {
    const votesCount = this.countActiveNukeVotes();
    const neededVotes = votesRequired(this.getActiveCount());
    this.broadcast({
      type: WsEventType.NUKE_VOTE_CAST, senderId, timestamp: Date.now(),
      payload: { votesCount, neededVotes },
    });
    if (resolve && votesCount >= neededVotes) this.destroyRoom("nuked");
  }

  webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean) {
    const [sessionId, , connectionId] = this.state.getTags(ws);
    return this.handleParticipantDisconnect(sessionId, connectionId);
  }

  webSocketError(ws: WebSocket, _error: any) {
    const [sessionId, , connectionId] = this.state.getTags(ws);
    return this.handleParticipantDisconnect(sessionId, connectionId);
  }

  private handleParticipantDisconnect(sessionId: string, connectionId?: string) {
    if (!sessionId || !this.schemaReady) return;
    const now = Date.now();
    const updated = Array.from(this.db.exec(
      `UPDATE participants SET is_active = 0, last_seen_at = ?
       WHERE participant_id = ? AND is_active = 1 AND (? IS NULL OR connection_id = ?) RETURNING public_id`,
      now, sessionId, connectionId ?? null, connectionId ?? null
    ));
    if (!updated.length) return;
    this.closeSessionSockets(sessionId, "User Left");
    if (this.getActiveCount() === 0) {
      this.db.exec("UPDATE room SET empty_until = ?", now + RECONNECT_MS + EMPTY_GRACE_MS);
    }
    return this.scheduleAlarm();
  }

  // A Durable Object has one alarm. Persist the deadlines in SQLite so cleanup
  // survives hibernation, and never move destruction past the room's original TTL.
  private scheduleAlarm() {
    const room = this.getRoom();
    if (!room) return;
    const [pending] = Array.from(this.db.exec("SELECT MIN(last_seen_at) AS since FROM participants WHERE is_active = 0"));
    return this.state.storage.setAlarm(Math.min(
      expiryTime(room.expires_at),
      room.empty_until ?? Infinity,
      pending.since == null ? Infinity : Number(pending.since) + RECONNECT_MS
    ));
  }

  async alarm() {
    const room = this.getRoom();
    if (!room) return;
    if (!this.isLive(room)) {
      this.destroyRoom("expired");
      return;
    }
    // Re-evaluate current state on delivery. A peer may have rejoined or
    // disconnected again since this particular alarm was first scheduled.
    const departed = Array.from(this.db.exec(
      "DELETE FROM participants WHERE is_active = 0 AND last_seen_at <= ? RETURNING participant_id, public_id",
      Date.now() - RECONNECT_MS
    ));
    if (departed.length) {
      const participants = this.getActiveParticipants();
      for (const peer of departed) {
        this.db.exec("DELETE FROM nuke_votes WHERE participant_id = ?", peer.participant_id);
        this.broadcast({
          type: WsEventType.PEER_LEFT, senderId: peer.public_id, timestamp: Date.now(),
          payload: { participantId: peer.public_id, participants },
        });
      }
      // Don't resolve an irreversible vote based on another peer's brief disconnect.
      const pending = Array.from(this.db.exec("SELECT 1 FROM participants WHERE is_active = 0 LIMIT 1"));
      this.publishVotes("server", pending.length === 0);
    }
    await this.scheduleAlarm();
  }

  private destroyRoom(reason: "nuked" | "expired") {
    if (!this.schemaReady) return;
    this.broadcast({
      type: reason === "nuked" ? WsEventType.ROOM_NUKED : WsEventType.ROOM_EXPIRED,
      senderId: "server", timestamp: Date.now(), payload: {},
    });
    this.db.exec("DROP TABLE IF EXISTS nuke_votes");
    this.db.exec("DROP TABLE IF EXISTS messages");
    this.db.exec("DROP TABLE IF EXISTS participants");
    this.db.exec("DROP TABLE IF EXISTS room");
    this.schemaReady = false;
    this.state.storage.deleteAlarm();
    for (const ws of this.state.getWebSockets()) {
      try { ws.close(1000, reason === "nuked" ? "ROOM_NUKED" : "ROOM_EXPIRED"); } catch { /* Already closed. */ }
    }
  }

  private getActiveParticipants() {
    return Array.from(this.db.exec(
      `SELECT public_id AS id, identity_name AS identity, avatar_svg AS avatar, joined_at AS joinedAt
       FROM participants WHERE is_active = 1 ORDER BY joined_at, rowid`
    ), row => ({ ...row, isActive: true }));
  }

  private getActiveCount(): number {
    return Number(Array.from(this.db.exec("SELECT COUNT(*) as count FROM participants WHERE is_active = 1"))[0].count);
  }

  private getPublicIdForSession(sessionId: string | null): string | null {
    if (!sessionId) return null;
    const [row] = Array.from(this.db.exec(
      "SELECT public_id FROM participants WHERE participant_id = ? AND is_active = 1", sessionId
    ));
    return row?.public_id as string ?? null;
  }

  private countActiveNukeVotes(): number {
    const cursor = this.db.exec(`
      SELECT COUNT(*) as count FROM nuke_votes
      INNER JOIN participants ON nuke_votes.participant_id = participants.participant_id
      WHERE participants.is_active = 1
    `);
    const rows = Array.from(cursor);
    return rows.length > 0 ? (rows[0] as any).count : 0;
  }

  private broadcast(msg: any, excludeSessionId?: string) {
    const payload = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      const tags = this.state.getTags(ws);
      if (excludeSessionId && tags[0] === excludeSessionId) {
        continue;
      }
      try {
        ws.send(payload);
      } catch (e) {
        // Socket closed
      }
    }
  }

  // Forward a message to the WebSocket whose publicId (tags[1]) matches targetPublicId
  private forwardToPublicId(targetPublicId: string, msg: any) {
    const payload = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      const tags = this.state.getTags(ws);
      // tags[0] = sessionId (private), tags[1] = publicId (routable)
      if (tags[1] === targetPublicId) {
        try {
          ws.send(payload);
        } catch (e) {
          // Socket dead
        }
        return;
      }
    }
  }
}
