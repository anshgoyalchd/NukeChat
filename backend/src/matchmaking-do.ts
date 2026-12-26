export class MatchmakingDO implements DurableObject {
  private state: DurableObjectState;
  private db: any;
  private lastSampled = 0;

  constructor(state: DurableObjectState, _env: any) {
    this.state = state;
    this.db = this.state.storage.sql;
    this.initializeDb();
  }

  private initializeDb() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS matchmaking (
        room_code TEXT PRIMARY KEY,
        internal_room_id TEXT NOT NULL,
        salt TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
    `);
  }

  async fetch(request: Request): Promise<Response> {
    this.initializeDb();
    const url = new URL(request.url);
    const path = url.pathname;

    // Prune expired rooms
    const nowIso = new Date().toISOString();
    this.db.exec("DELETE FROM matchmaking WHERE expires_at <= ?", nowIso);

    if (path === "/register") {
      const data: any = await request.json();
      this.db.exec(
        "INSERT OR REPLACE INTO matchmaking (room_code, internal_room_id, salt, expires_at) VALUES (?, ?, ?, ?)",
        data.roomCode,
        data.internalRoomId,
        data.salt,
        data.expiresAt
      );
      return Response.json({ success: true });
    }

    if (path === "/pop") {
      // Rotate through indexed row IDs so a later room gets a turn even if an
      // earlier batch is full. Wrap once, never repeating a row in a batch.
      const select = "SELECT rowid AS seq, * FROM matchmaking";
      const rows: any[] = Array.from(this.db.exec(
        select + " WHERE rowid > ? ORDER BY rowid LIMIT 6", this.lastSampled
      ));
      if (rows.length < 6 && this.lastSampled) {
        rows.push(...Array.from(this.db.exec(
          select + " WHERE rowid <= ? ORDER BY rowid LIMIT ?", this.lastSampled, 6 - rows.length
        )));
      }
      if (!rows.length) return new Response(null, { status: 404 });
      this.lastSampled = rows[rows.length - 1].seq;
      // Keep the choice random within the bounded sample.
      for (let i = rows.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [rows[i], rows[j]] = [rows[j], rows[i]];
      }
      const candidates = rows.map(row => ({
        roomCode: row.room_code, internalRoomId: row.internal_room_id,
        salt: row.salt, expiresAt: row.expires_at,
      }));
      return Response.json({ ...candidates[0], candidates });
    }

    if (path === "/remove") {
      const data: any = await request.json();
      this.db.exec("DELETE FROM matchmaking WHERE room_code = ? AND internal_room_id = ?", data.roomCode, data.internalRoomId);
      return Response.json({ success: true });
    }

    return new Response("Matchmaking endpoint not found", { status: 404 });
  }
}
