import { WsEnvelope, WsEventType } from "../../shared/types";

export class RoomDO implements DurableObject {
  private state: DurableObjectState;
  private env: any;
  private db: any;

  constructor(state: DurableObjectState, env: any) {
    this.state = state;
    this.env = env;
    this.db = this.state.storage.sql;
    this.initializeDb();
  }

  private initializeDb() {
    try {
      // BUG-006 fix: enable foreign key enforcement at the start of every session
      this.db.exec("PRAGMA foreign_keys = ON;");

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
          host_key TEXT
        );
      `);
      try {
        this.db.exec("ALTER TABLE room ADD COLUMN host_id TEXT;");
      } catch (e) {}
      try {
        this.db.exec("ALTER TABLE room ADD COLUMN host_key TEXT;");
      } catch (e) {}
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS participants (
          participant_id TEXT PRIMARY KEY,
          public_id TEXT UNIQUE NOT NULL,
          identity_name TEXT NOT NULL,
          avatar_svg TEXT NOT NULL,
          joined_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          is_active INTEGER DEFAULT 1
        );
      `);
      // BUG-004 fix: add public_id column to existing DO instances that pre-date this migration
      try {
        this.db.exec("ALTER TABLE participants ADD COLUMN public_id TEXT;");
      } catch (e) {}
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
    } catch (e) {
      console.error("SQL Init Error:", e);
    }
  }

  async fetch(request: Request): Promise<Response> {
    this.initializeDb();
    const url = new URL(request.url);
    const path = url.pathname;

    // REST: Initialize Room
    if (path === "/internal-create") {
      const data: any = await request.json();
      
      this.db.exec(
        `INSERT OR REPLACE INTO room (room_id, public_code, room_type, visibility, created_at, expires_at, state, salt, host_id, host_key)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
        data.internalRoomId,
        data.publicCode,
        data.type,
        data.visibility,
        Date.now(),
        data.expiresAt,
        data.salt,
        data.hostId || null,
        data.hostKey || null
      );

      // Set authoritative alarm for natural room expiration
      const alarmTime = new Date(data.expiresAt).getTime();
      await this.state.storage.setAlarm(alarmTime);

      return Response.json({ success: true });
    }

    // REST: Dynamic Synchronization of Offline Room with Cloudflare DO
    if (path === "/internal-sync") {
      const data: any = await request.json();
      const cursor = this.db.exec("SELECT room_id, room_type, expires_at, state, salt, host_id, host_key FROM room LIMIT 1");
      const rows = Array.from(cursor) as any[];

      if (rows.length > 0) {
        // Room already registered in DO
        const roomRow = rows[0];
        const hostKeyMatch = !roomRow.host_key || (data.hostKey && data.hostKey === roomRow.host_key);

        if (hostKeyMatch && data.hostId) {
          this.db.exec("UPDATE room SET host_id = ?, state = 'ACTIVE' WHERE room_id = ?", data.hostId, roomRow.room_id);
        } else {
          this.db.exec("UPDATE room SET state = 'ACTIVE' WHERE room_id = ?", roomRow.room_id);
        }

        // Restore expiration alarm if still in future
        const targetAlarm = new Date(roomRow.expires_at).getTime();
        if (targetAlarm > Date.now()) {
          await this.state.storage.setAlarm(targetAlarm);
        }

        return Response.json({
          success: true,
          internalRoomId: roomRow.room_id,
          expiresAt: roomRow.expires_at,
          salt: roomRow.salt,
          hostId: data.hostId || roomRow.host_id,
        });
      }

      // Room record does not exist yet: provision it cleanly
      const internalRoomId = crypto.randomUUID();
      const expiresAt = data.expiresAt || new Date(Date.now() + 2 * 3600 * 1000).toISOString();
      const salt =
        data.salt ||
        Array.from(crypto.getRandomValues(new Uint8Array(8)))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");

      this.db.exec(
        `INSERT INTO room (room_id, public_code, room_type, visibility, created_at, expires_at, state, salt, host_id, host_key)
         VALUES (?, ?, ?, 'private', ?, ?, 'ACTIVE', ?, ?, ?)`,
        internalRoomId,
        data.roomCode,
        data.type || "meet",
        Date.now(),
        expiresAt,
        salt,
        data.hostId || null,
        data.hostKey || null
      );

      // Set authoritative alarm for natural room expiration
      const alarmTime = new Date(expiresAt).getTime();
      await this.state.storage.setAlarm(alarmTime);

      return Response.json({
        success: true,
        internalRoomId,
        expiresAt,
        salt,
        hostId: data.hostId || null,
      });
    }

    // REST: Verify room eligibility before WebSocket connect
    if (path === "/internal-check-join") {
      const cursor = this.db.exec("SELECT room_id, room_type, expires_at, state, salt, host_id FROM room LIMIT 1");
      const rows = Array.from(cursor);

      if (rows.length === 0) {
        return new Response("Room not found", { status: 404 });
      }

      const roomRow: any = rows[0];
      if (roomRow.state !== "ACTIVE") {
        return new Response("Room is inactive", { status: 404 });
      }

      // Check current participant count
      const partCursor = this.db.exec("SELECT COUNT(*) as count FROM participants WHERE is_active = 1");
      const count = (Array.from(partCursor)[0] as any).count;

      return Response.json({
        success: true,
        internalRoomId: roomRow.room_id,
        type: roomRow.room_type,
        expiresAt: roomRow.expires_at,
        participantCount: count,
        salt: roomRow.salt,
        hostId: roomRow.host_id,
      });
    }

    // REST: Explicit clean departure (via beacon or REST)
    if (path === "/internal-leave") {
      const body: any = await request.json().catch(() => ({}));
      const sessionId = body.sessionId;
      if (sessionId) {
        this.handleParticipantDisconnect(sessionId);
      }
      return Response.json({ success: true });
    }

    // WebSocket upgrade path
    if (request.headers.get("Upgrade") === "websocket") {
      const sessionId = url.searchParams.get("sessionId");
      const identity = url.searchParams.get("identity") || "Anonymous";
      const avatar = url.searchParams.get("avatar") || "";

      if (!sessionId) {
        return new Response("Session ID required", { status: 400 });
      }

      // Read room details
      let roomCursor = this.db.exec("SELECT room_type, state, host_id, host_key FROM room LIMIT 1");
      let roomRows = Array.from(roomCursor) as any[];
      const providedHostKey = url.searchParams.get("hostKey");

      if (roomRows.length === 0) {
        if (providedHostKey) {
          // Auto-provision offline room when creator connects via WebSocket
          const internalRoomId = crypto.randomUUID();
          const expiresAt = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
          const salt = Array.from(crypto.getRandomValues(new Uint8Array(8)))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");

          this.db.exec(
            "INSERT INTO room (room_id, public_code, room_type, visibility, expires_at, state, salt, host_key, host_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            internalRoomId,
            url.pathname.split("/").pop() || "meet",
            "meet",
            "private",
            expiresAt,
            "ACTIVE",
            salt,
            providedHostKey,
            sessionId
          );

          await this.state.storage.setAlarm(new Date(expiresAt).getTime());
          roomCursor = this.db.exec("SELECT room_type, state, host_id, host_key FROM room LIMIT 1");
          roomRows = Array.from(roomCursor) as any[];
        } else {
          return new Response("Room not found or inactive", { status: 404 });
        }
      } else if (roomRows[0].state !== "ACTIVE") {
        return new Response("Room not found or inactive", { status: 404 });
      }

      // Restore authoritative expiration alarm if room is active (in case a 5-minute empty-room grace alarm was pending)
      const expiryCursor = this.db.exec("SELECT expires_at FROM room LIMIT 1");
      const expiryRows = Array.from(expiryCursor) as any[];
      if (expiryRows.length > 0 && expiryRows[0].expires_at) {
        const trueAlarmTime = new Date(expiryRows[0].expires_at).getTime();
        if (trueAlarmTime > Date.now()) {
          await this.state.storage.setAlarm(trueAlarmTime);
        }
      }

      let currentHostId = roomRows[0].host_id;
      const expectedHostKey = roomRows[0].host_key;

      // Creator Reclaim Check:
      const isHostKeyMatch = !!(providedHostKey && expectedHostKey && providedHostKey === expectedHostKey);

      // Reclaim host role if creator provided valid hostKey, or for non-meet rooms if no host set yet
      if (isHostKeyMatch) {
        const previousHostId = currentHostId;
        currentHostId = sessionId;
        this.db.exec("UPDATE room SET host_id = ?", sessionId);
        if (previousHostId && previousHostId !== sessionId) {
          this.broadcast({
            type: "HOST_CHANGED",
            senderId: "server",
            timestamp: Date.now(),
            payload: { hostId: sessionId },
          });
        }
      } else if (!currentHostId && roomRows[0].room_type !== "meet") {
        currentHostId = sessionId;
        this.db.exec("UPDATE room SET host_id = ?", sessionId);
      }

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

      // BUG-004 fix: generate a per-room public ID that peers see, keeping sessionId private.
      // publicId is a random UUID generated fresh each time the same user joins or rejoins.
      // It is stored alongside the private sessionId so the server can route signals by publicId
      // without exposing the sessionId to other participants.
      const publicId = crypto.randomUUID();

      // Record participant in SQLite (store both private sessionId and public publicId)
      this.db.exec(
        `INSERT OR REPLACE INTO participants (participant_id, public_id, identity_name, avatar_svg, joined_at, last_seen_at, is_active)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        sessionId,
        publicId,
        finalIdentity,
        avatar,
        Date.now(),
        Date.now()
      );

      // Perform WebSocket Upgrade
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      // Tag the WebSocket with [sessionId (private), publicId (routable by peers)]
      this.state.acceptWebSocket(server, [sessionId, publicId]);

      const activeList = this.getActiveParticipants();

      // Look up the publicId for the host (since host_id is stored as sessionId internally)
      const hostPublicId = currentHostId ? this.getPublicIdForSession(currentHostId) : null;

      // Send directly to the joining client so they don't miss the event during transition.
      // We wrap it in a setTimeout and try/catch block to let the HTTP upgrade response complete
      // and prevent throwing "WebSocket not open" handshake exceptions.
      setTimeout(() => {
        try {
          server.send(
            JSON.stringify({
              type: WsEventType.ROOM_JOINED,
              // senderId uses publicId — sessionId is never broadcast to other peers
              senderId: publicId,
              timestamp: Date.now(),
              payload: {
                identity: finalIdentity,
                avatar: avatar,
                joinedAt: Date.now(),
                participants: activeList,
                hostId: hostPublicId,
                // selfPublicId tells this client which ID to use for self-identification
                // when comparing against envelope.senderId from other events.
                selfPublicId: publicId,
              },
            })
          );

          // Send chat history for Timed Chat safely after handshake
          if (roomRows[0].room_type === "timed") {
            const histCursor = this.db.exec("SELECT message_id, sender_id, timestamp, nonce, ciphertext FROM messages ORDER BY timestamp ASC LIMIT 50");
            const history = Array.from(histCursor).map((row: any) => ({
              messageId: row.message_id,
              senderId: row.sender_id,
              timestamp: row.timestamp,
              nonce: row.nonce,
              ciphertext: row.ciphertext,
            }));

            server.send(
              JSON.stringify({
                type: "HISTORY",
                senderId: "server",
                timestamp: Date.now(),
                payload: history,
              })
            );
          }
        } catch (e) {
          // Socket closed during transition
        }
      }, 200);

      // Broadcast to all other participants (using publicId, never sessionId)
      this.broadcast({
        type: WsEventType.ROOM_JOINED,
        senderId: publicId,
        timestamp: Date.now(),
        payload: {
          identity: finalIdentity,
          avatar: avatar,
          joinedAt: Date.now(),
          participants: activeList,
          hostId: hostPublicId,
        },
      }, sessionId);

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not found", { status: 404 });
  }

  // WebSocket Message Recipient (Hibernation Hook)
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    try {
      const tags = this.state.getTags(ws);
      const sessionId = tags[0];
      // BUG-004: publicId is the peer-visible identifier; sessionId stays server-side only
      const publicId = tags[1] || sessionId; // fallback for existing sessions without publicId

      if (typeof message !== "string") return;

      // BUG-005 fix: Reject oversized payloads before any processing.
      // 64 KB is generous for chat messages and WebRTC signals.
      const MAX_PAYLOAD_BYTES = 65_536;
      if (message.length > MAX_PAYLOAD_BYTES) {
        try {
          ws.close(1009, "Message too large");
        } catch (e) {}
        return;
      }

      const envelope: WsEnvelope = JSON.parse(message);

      // Update heartbeat
      this.db.exec("UPDATE participants SET last_seen_at = ?, is_active = 1 WHERE participant_id = ?", Date.now(), sessionId);

      switch (envelope.type) {
        case WsEventType.MESSAGE_SENT: {
          const roomCursor = this.db.exec("SELECT room_type FROM room LIMIT 1");
          const roomRows = Array.from(roomCursor) as any[];
          if (roomRows.length === 0) return;

          const currentType = roomRows[0].room_type;
          if (currentType === "meet") {
            // Broadcast classroom Q&A message — use publicId as senderId
            this.broadcast({
              type: WsEventType.MESSAGE_BROADCAST,
              senderId: publicId,
              timestamp: Date.now(),
              payload: envelope.payload,
            }, sessionId);
            break;
          }

          if (currentType !== "timed") return;

          const payload = envelope.payload;

          // Store publicId as sender_id so history readers can correlate without sessionId
          this.db.exec(
            "INSERT INTO messages (message_id, sender_id, timestamp, nonce, ciphertext) VALUES (?, ?, ?, ?, ?)",
            payload.messageId,
            publicId,
            Date.now(),
            payload.nonce,
            payload.ciphertext
          );

          // Broadcast message with publicId as senderId
          this.broadcast({
            type: WsEventType.MESSAGE_BROADCAST,
            senderId: publicId,
            timestamp: Date.now(),
            payload: {
              messageId: payload.messageId,
              nonce: payload.nonce,
              ciphertext: payload.ciphertext,
            },
          });
          break;
        }

        case WsEventType.SIGNAL: {
          // Forward signaling packet for WebRTC directly to target participant.
          // The client sends targetId as the peer's publicId (not sessionId).
          const payload = envelope.payload;
          this.forwardToPublicId(payload.targetId, {
            type: WsEventType.SIGNAL,
            senderId: publicId,  // receiver learns sender's publicId, not sessionId
            timestamp: Date.now(),
            payload: {
              signal: payload.signal,
            },
          });
          break;
        }

        case WsEventType.NUKE_VOTE_CAST: {
          // Register vote by private sessionId (server auth), broadcast with publicId
          this.db.exec("INSERT OR REPLACE INTO nuke_votes (participant_id, voted_at) VALUES (?, ?)", sessionId, Date.now());

          const activeVotes = this.countActiveNukeVotes();
          const activeCount = this.getActiveCount();

          this.broadcast({
            type: WsEventType.NUKE_VOTE_CAST,
            senderId: publicId,
            timestamp: Date.now(),
            payload: {
              votesCount: activeVotes,
              neededVotes: Math.floor(activeCount / 2) + 1,
            },
          });

          if (activeVotes > activeCount / 2) {
            this.destroyRoom("nuked");
          }
          break;
        }

        case WsEventType.ROOM_LEFT:
          this.handleParticipantDisconnect(sessionId, publicId);
          try {
            ws.close(1000, "User Left");
          } catch (e) {}
          break;

        case WsEventType.HEARTBEAT:
          ws.send(JSON.stringify({ type: "PONG", senderId: "server", timestamp: Date.now(), payload: {} }));
          break;
      }
    } catch (e) {
      // Ignored
    }
  }

  // WebSocket Closed (Hibernation Hook)
  webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean) {
    const tags = this.state.getTags(ws);
    const sessionId = tags[0];
    const publicId = tags[1] || sessionId;
    if (sessionId) {
      this.handleParticipantDisconnect(sessionId, publicId);
    }
  }

  // WebSocket Errored (Hibernation Hook)
  webSocketError(ws: WebSocket, _error: any) {
    const tags = this.state.getTags(ws);
    const sessionId = tags[0];
    const publicId = tags[1] || sessionId;
    if (sessionId) {
      this.handleParticipantDisconnect(sessionId, publicId);
    }
  }

  // Natural DO Expiration Handler
  async alarm() {
    this.destroyRoom("expired");
  }

  // Grace Period and Clean Departure Management
  // BUG-004: accepts publicId so PEER_LEFT broadcast uses public identifier, not private sessionId
  private handleParticipantDisconnect(sessionId: string, publicId?: string) {
    if (!sessionId) return;
    const broadcastId = publicId || sessionId;

    // Set is_active = 0 in database
    this.db.exec("UPDATE participants SET is_active = 0 WHERE participant_id = ?", sessionId);

    // Start 10-second grace period to allow brief reconnects (tab switch, network transition)
    setTimeout(() => {
      try {
        const checkCursor = this.db.exec("SELECT is_active FROM participants WHERE participant_id = ?", sessionId);
        const rows = Array.from(checkCursor) as any[];

        if (rows.length > 0 && rows[0].is_active === 0) {
          // Permanently erase session records
          this.db.exec("DELETE FROM participants WHERE participant_id = ?", sessionId);
          this.db.exec("DELETE FROM nuke_votes WHERE participant_id = ?", sessionId);

          const remainingParticipants = this.getActiveParticipants();

          // Broadcast peer departure — use publicId so peers can correlate with known participant.id
          this.broadcast({
            type: WsEventType.PEER_LEFT,
            senderId: broadcastId,
            timestamp: Date.now(),
            payload: {
              participantId: broadcastId,
              participants: remainingParticipants,
            },
          });

          // Auto-destruction check
          this.checkAutoDestruction();
        }
      } catch (err) {
        console.error("[RoomDO] Disconnect handling error:", err);
      }
    }, 10000);
  }

  private checkAutoDestruction() {
    const activeCount = this.getActiveCount();
    if (activeCount === 0) {
      // Allow a 5-minute grace period before expiring if empty, so users can switch apps/share links
      const graceAlarm = Date.now() + 5 * 60 * 1000;
      this.state.storage.setAlarm(graceAlarm);
    }
  }

  // Destroy room data and purge SQLite
  private destroyRoom(reason: "nuked" | "expired") {
    try {
      this.db.exec("UPDATE room SET state = 'DESTROYED'");

      // Notify clients
      const destroyType = reason === "nuked" ? WsEventType.ROOM_NUKED : WsEventType.ROOM_EXPIRED;
      this.broadcast({
        type: destroyType,
        senderId: "server",
        timestamp: Date.now(),
        payload: {},
      });

      // Clear DO alarm
      this.state.storage.deleteAlarm();

      // Wipe SQLite database tables completely
      // Note: foreign_keys OFF is intentional here — we're doing a full wipe in sequence,
      // so constraint order doesn't matter. We re-enable it after the purge.
      this.db.exec("PRAGMA foreign_keys = OFF;");
      this.db.exec("DROP TABLE IF EXISTS nuke_votes;");
      this.db.exec("DROP TABLE IF EXISTS messages;");
      this.db.exec("DROP TABLE IF EXISTS participants;");
      this.db.exec("DROP TABLE IF EXISTS room;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec("VACUUM;");

      // Close all sockets
      for (const ws of this.state.getWebSockets()) {
        try {
          ws.close(1000, reason === "nuked" ? "ROOM_NUKED" : "ROOM_EXPIRED");
        } catch (e) {
          // Ignored
        }
      }
    } catch (e) {
      console.error("Purge Room DB Error:", e);
    }
  }

  // Returns the participant list using publicId as the peer-visible identifier
  private getActiveParticipants(): any[] {
    const cursor = this.db.exec("SELECT participant_id, public_id, identity_name, avatar_svg FROM participants WHERE is_active = 1");
    return Array.from(cursor).map((row: any) => ({
      // BUG-004 fix: expose publicId (or fall back to participant_id for migrated instances)
      id: row.public_id || row.participant_id,
      identity: row.identity_name,
      avatar: row.avatar_svg,
    }));
  }

  private getActiveCount(): number {
    const cursor = this.db.exec("SELECT COUNT(*) as count FROM participants WHERE is_active = 1");
    const rows = Array.from(cursor);
    return rows.length > 0 ? (rows[0] as any).count : 0;
  }

  // Look up a participant's publicId given their private sessionId
  private getPublicIdForSession(sessionId: string): string | null {
    try {
      const cursor = this.db.exec("SELECT public_id FROM participants WHERE participant_id = ? LIMIT 1", sessionId);
      const rows = Array.from(cursor) as any[];
      return rows.length > 0 ? (rows[0].public_id || null) : null;
    } catch (e) {
      return null;
    }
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
      if (tags[1] === targetPublicId || tags[0] === targetPublicId) {
        try {
          ws.send(payload);
        } catch (e) {
          // Socket dead
        }
        return;
      }
    }
  }

  /** @deprecated Use forwardToPublicId instead. Kept for offline-meet daemon compatibility. */
  private forwardToParticipant(targetId: string, msg: any) {
    this.forwardToPublicId(targetId, msg);
  }
}
