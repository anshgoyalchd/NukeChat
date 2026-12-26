import { Hono } from "hono";
import { cors } from "hono/cors";
import { roomCapacity } from "./room-policy";
import { normalizeRoomCode } from "../../shared/room-code";
export { normalizeRoomCode };
import { RoomType, RoomVisibility } from "../../shared/types";
import { allowAdmission, checkRateLimit } from "./rate-limiter";

// Hono bindings interface
export interface Env {
  ROOM_DO: DurableObjectNamespace;
  MATCHMAKING_DO: DurableObjectNamespace;
  MAX_ROOM_CAPACITY_TIMED: string;
  MAX_ROOM_CAPACITY_P2P: string;
  MAX_ROOM_CAPACITY_MEET?: string;
  NUM_MATCHMAKING_SHARDS: string;
  // METERED_API_KEY and METERED_APP_NAME are now managed via `wrangler secret put`
  // and are NOT stored in vars/wrangler.json. Remove them from wrangler.json if present.
}

// Allowed origins for CORS — restricts API calls to the production domain and local dev
const ALLOWED_ORIGINS = [
  "https://nuke-chat.pages.dev",
  "http://localhost:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
  "http://127.0.0.1:5173",
  "http://localhost:8080",
  "http://localhost:8443",
];

const app = new Hono<{ Bindings: Env }>();

// Enable CORS for API routes — restrict to known origins only
app.use(
  "/api/*",
  cors({
    origin: (origin) => (ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]),
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "X-Session-ID"],
    exposeHeaders: ["Retry-After"],
  })
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract the best available client identifier for rate limiting. */
function getClientKey(c: any): string {
  return (
    c.req.header("CF-Connecting-IP") ||
    c.req.header("X-Forwarded-For")?.split(",")[0].trim() ||
    "unknown"
  );
}

/** Return a 429 response with Retry-After header. */
function tooManyRequests(c: any): Response {
  c.header("Retry-After", "60");
  return c.json({ success: false, error: "Too many requests. Please slow down." }, 429);
}

function generateRoomCode(): string {
  const CHARSET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars, no ambiguous I/O/0/1
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes)
    .map((b) => CHARSET[b % CHARSET.length])
    .join("");
}

async function readBody(req: Request) {
  const body: any = await req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? body : null;
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 128;
}

// Fast WAN Connectivity Health Check Probe
app.get("/api/ping", (c) => {
  return c.json({ ok: true, timestamp: Date.now() });
});

// REST: Synchronize & Register Offline Room with Cloudflare DO
app.post("/api/room/sync", async (c) => {
  // Rate limit: 10 syncs/minute per IP
  if (!checkRateLimit("sync:" + getClientKey(c), 10, 60_000)) return tooManyRequests(c);

  const body = await readBody(c.req.raw);
  const roomCode = normalizeRoomCode(body?.roomCode);
  if (!roomCode || !isIdentifier(body.hostKey) ||
      (body.hostId != null && !isIdentifier(body.hostId)) ||
      (body.type !== undefined && body.type !== "meet")) {
    return c.json({ success: false, error: "Invalid offline meeting details" }, 400);
  }
  const { hostKey, hostId } = body;
  const type = "meet";
  const now = Date.now();
  const latest = now + 120 * 60000;
  const expiry = body.expiresAt === undefined ? latest :
    typeof body.expiresAt === "number" ? body.expiresAt :
    typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : NaN;
  if (!Number.isFinite(expiry) || expiry <= now) {
    return c.json({ success: false, error: "Invalid or expired meeting" }, 400);
  }
  // A client timestamp cannot extend the two-hour server limit.
  const expiresAt = new Date(Math.min(expiry, latest)).toISOString();
  const salt = typeof body.salt === "string" && /^[0-9a-f]{16}$/i.test(body.salt) ? body.salt : undefined;

  const id = c.env.ROOM_DO.idFromName(roomCode);
  const stub = c.env.ROOM_DO.get(id);

  try {
    const syncRes = await stub.fetch(
      new Request("http://room/internal-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roomCode,
          type,
          expiresAt,
          salt,
          hostKey,
          hostId,
        }),
      })
    );

    if (!syncRes.ok) {
      const status = syncRes.status;
      return c.json({ success: false, error: "Unable to synchronize meeting" },
        status === 403 || status === 404 || status === 409 ? status : 500);
    }
    const syncData: any = await syncRes.json();
    if (!syncData.success) return c.json({ success: false, error: "Meeting sync failed" }, 500);
    return c.json({
      success: true,
      roomCode,
      type,
      expiresAt: syncData.expiresAt || expiresAt,
      salt: syncData.salt || salt,
      hostId: syncData.hostId ?? null,
    });
  } catch {
    return c.json({ success: false, error: "Failed to sync room" }, 500);
  }
});

// REST: Create Room
app.post("/api/room/create", async (c) => {
  // Rate limit: 5 room creations/minute per IP (prevents room-spam DoS)
  if (!checkRateLimit(`create:${getClientKey(c)}`, 5, 60_000)) return tooManyRequests(c);

  const body = await readBody(c.req.raw);
  if (!body) return c.json({ success: false, error: "Expected a JSON object" }, 400);
  const type: RoomType = body.type === undefined ? "timed" : body.type;
  const visibility: RoomVisibility = body.visibility === undefined ? "private" : body.visibility;
  if (!["timed", "p2p", "meet"].includes(type)) {
    return c.json({ success: false, error: "Invalid room type" }, 400);
  }
  if (!["private", "open"].includes(visibility) || (type !== "timed" && visibility === "open")) {
    return c.json({ success: false, error: "Only timed rooms can be open" }, 400);
  }
  const requested = body.expiresInMinutes === undefined ? 30 : body.expiresInMinutes;
  const expiresInMinutes = type !== "timed" ? 120 :
    typeof requested === "string" && /^\d+$/.test(requested) ? Number(requested) : requested;
  if (!Number.isInteger(expiresInMinutes) || expiresInMinutes < 15 || expiresInMinutes > 120) {
    return c.json({ success: false, error: "Expiration must be 15–120 whole minutes" }, 400);
  }

  const publicCode = body.publicCode === undefined ? generateRoomCode() : normalizeRoomCode(body.publicCode);
  if (!publicCode || (body.hostKey !== undefined && !isIdentifier(body.hostKey))) {
    return c.json({ success: false, error: "Invalid room code or host key" }, 400);
  }
  const internalRoomId = crypto.randomUUID();
  const hostKey = body.hostKey || crypto.randomUUID();
  
  // Ephemeral Salt for key derivation on clients
  const salt = Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const expiresAt = new Date(Date.now() + expiresInMinutes * 60000).toISOString();

  // Route to the specific DO instance named publicCode
  const id = c.env.ROOM_DO.idFromName(publicCode);
  const stub = c.env.ROOM_DO.get(id);

  try {
    const initRes = await stub.fetch(
      new Request("http://room/internal-create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          internalRoomId,
          publicCode,
          type,
          visibility,
          expiresAt,
          salt,
          hostKey,
        }),
      })
    );

    if (initRes.status === 409) return c.json({ success: false, error: "Room code already in use" }, 409);
    const initData: any = await initRes.json();
    if (!initData.success) {
      return c.json({ success: false, error: "Failed to initialize room DO" }, 500);
    }

    // Register in matchmaking shard if open
    if (type === "timed" && visibility === "open") {
      const numShards = parseInt(c.env.NUM_MATCHMAKING_SHARDS || "3");
      const shardNum = Math.floor(Math.random() * numShards);
      const shardId = c.env.MATCHMAKING_DO.idFromName(`shard-${shardNum}`);
      const shardStub = c.env.MATCHMAKING_DO.get(shardId);

      const registration = await shardStub.fetch(
        new Request("http://matchmaking/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            roomCode: publicCode,
            internalRoomId,
            salt,
            expiresAt,
          }),
        })
      ).catch(() => null);
      if (!registration?.ok) {
        // A failed registration must not strand the creator with an unknown active room.
        // If a response was lost after registration, matchmaking prunes the stale entry.
        await stub.fetch(new Request("http://room/internal-cancel-create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ internalRoomId }),
        }));
        return c.json({ success: false, error: "Unable to register open room. Please retry." }, 503);
      }
    }

    return c.json({
      success: true,
      roomCode: publicCode,
      internalRoomId,
      salt,
      expiresAt,
      hostKey,
    });
  } catch {
    return c.json({ success: false, error: "Failed to create room" }, 500);
  }
});

// REST: Check Room Join Eligibility
app.post("/api/room/join", async (c) => {
  const body = await readBody(c.req.raw);
  const roomCode = normalizeRoomCode(body?.roomCode);
  const sessionId = c.req.header("X-Session-ID");
  const ip = getClientKey(c);
  if (!roomCode || (sessionId !== undefined && !isIdentifier(sessionId))) {
    if (!checkRateLimit(`invalid-join:${ip}`, 20)) return tooManyRequests(c);
    return c.json({ success: false, error: "Invalid room or session" }, 400);
  }
  if (!allowAdmission("join", ip, roomCode, sessionId, roomCapacity("meet", c.env))) return tooManyRequests(c);

  const id = c.env.ROOM_DO.idFromName(roomCode);
  const stub = c.env.ROOM_DO.get(id);

  try {
    const checkRes = await stub.fetch(new Request("http://room/internal-check-join", {
      method: "POST", headers: isIdentifier(sessionId) ? { "X-Session-ID": sessionId } : {},
    }));
    if (checkRes.status === 404) {
      return c.json({ success: false, error: "Room not found or has been destroyed" }, 404);
    }

    if (!checkRes.ok) return c.json({ success: false, error: "Room lookup failed" }, 503);
    const checkData: any = await checkRes.json();
    const capacityLimit = roomCapacity(checkData.type, c.env);

    if (!checkData.alreadyActive && checkData.participantCount >= capacityLimit) {
      return c.json({ success: false, error: `This room is full (${capacityLimit} max).` }, 403);
    }

    return c.json({
      success: true,
      roomCode: roomCode,
      internalRoomId: checkData.internalRoomId,
      type: checkData.type,
      expiresAt: checkData.expiresAt,
      salt: checkData.salt,
      participantCount: checkData.participantCount,
      hostId: checkData.hostId,
    });
  } catch (err: any) {
    return c.json({ success: false, error: "Unable to verify room eligibility." }, 500);
  }
});

// REST / Beacon: Immediate Participant Departure
app.post("/api/room/leave", async (c) => {
  const body = await readBody(c.req.raw);
  const roomCode = normalizeRoomCode(body?.roomCode);
  const sessionId = body?.sessionId;
  if (!roomCode || !isIdentifier(sessionId)) {
    return c.json({ success: false }, 400);
  }
  const id = c.env.ROOM_DO.idFromName(roomCode);
  const stub = c.env.ROOM_DO.get(id);
  const left = await stub.fetch(
    new Request("http://room/internal-leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    })
  ).catch(() => null);
  if (!left?.ok) return c.json({ success: false, error: "Leave failed" }, 503);
  return c.json({ success: true });
});

// REST: Random Chat Matchmaking
app.get("/api/matchmake", async (c) => {
  // Rate limit: 30 polls/minute per IP (client polls every 3s, so this allows 10 cycles)
  if (!checkRateLimit(`matchmake:${getClientKey(c)}`, 30, 60_000)) return tooManyRequests(c);

  const numShards = parseInt(c.env.NUM_MATCHMAKING_SHARDS || "3");
  const startShard = Math.floor(Math.random() * numShards);

  // Attempt to query matchmaking shards for an active open room
  for (let i = 0; i < numShards; i++) {
    const shardIndex = (startShard + i) % numShards;
    const shardId = c.env.MATCHMAKING_DO.idFromName(`shard-${shardIndex}`);
    const shardStub = c.env.MATCHMAKING_DO.get(shardId);

    try {
      const matchRes = await shardStub.fetch(new Request("http://matchmaking/pop", { method: "POST" }));
      if (matchRes.status === 200) {
        const batch: any = await matchRes.json();
        for (const match of batch.candidates || [batch]) {
          const room = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(match.roomCode));
          const response = await room.fetch(new Request("http://room/internal-check-join", { method: "POST" }));
          if (!response.ok && response.status !== 404) continue;
          const current: any = response.ok ? await response.json() : null;
          if (current && current.internalRoomId === match.internalRoomId &&
              current.type === "timed" && current.visibility === "open") {
            // Capacity can change again before upgrade. Keep a full room registered.
            if (current.participantCount >= roomCapacity("timed", c.env)) continue;
            return c.json({
              success: true,
              roomCode: match.roomCode,
              internalRoomId: current.internalRoomId,
              salt: current.salt,
              expiresAt: current.expiresAt,
            });
          }
          await shardStub.fetch(new Request("http://matchmaking/remove", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ roomCode: match.roomCode, internalRoomId: match.internalRoomId }),
          }));
        }
      }
    } catch (err) {
      // Shard fetch failed, proceed to next shard
    }
  }

  // If no rooms are available, return status waiting so client knows to try again
  return c.json(
    {
      success: false,
      status: "waiting",
      message: "No open chats are currently waiting. Create a room or wait for one to open.",
    },
    202
  );
});

// REST: Fetch temporary TURN/STUN ICE server configuration
app.get("/api/ice-servers", async (c) => {
  const apiKey = (c.env as any).METERED_API_KEY;
  const appName = (c.env as any).METERED_APP_NAME;

  // If the user configured custom Metered.ca credentials, fetch from their API
  if (apiKey && appName) {
    try {
      // 1. Try GET with apiKey (publishable key)
      let res = await fetch(`https://${appName}.metered.live/api/v1/turn/credentials?apiKey=${apiKey}`);
      if (res.status === 200) {
        const data = await res.json();
        if (Array.isArray(data)) {
          console.log("[P2P] Successfully fetched credentials via GET (apiKey) from Metered.ca");
          return c.json({ success: true, iceServers: data });
        }
      }

      // 2. Try POST with secretKey (admin/developer secret key)
      res = await fetch(`https://${appName}.metered.live/api/v1/turn/credential?secretKey=${apiKey}`, {
        method: "POST"
      });
      if (res.status === 200) {
        const data = (await res.json()) as any;
        const username = data.username;
        const password = data.password || data.credential;
        if (username && password) {
          const iceServers = [
            { urls: "stun:global.relay.metered.ca:80" },
            {
              urls: "turn:global.relay.metered.ca:80",
              username: username,
              credential: password,
            },
            {
              urls: "turn:global.relay.metered.ca:443",
              username: username,
              credential: password,
            },
            {
              urls: "turn:global.relay.metered.ca:443?transport=tcp",
              username: username,
              credential: password,
            },
          ];
          console.log("[P2P] Successfully generated credentials via POST (secretKey) and constructed iceServers");
          return c.json({ success: true, iceServers });
        }
      }
    } catch (e) {
      console.warn("[P2P] Failed to fetch TURN from custom Metered API, attempting fallback:", e);
    }
  }

  // Return reliable STUN and TURN relay configuration
  try {
    const iceServers = [
      { urls: "stun:stun.cloudflare.com:3478" },
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun2.l.google.com:19302" },
      {
        urls: "turn:openrelay.metered.ca:80",
        username: "openrelayproject",
        credential: "openrelayproject",
      },
      {
        urls: "turn:openrelay.metered.ca:443",
        username: "openrelayproject",
        credential: "openrelayproject",
      },
      {
        urls: "turn:openrelay.metered.ca:80?transport=tcp",
        username: "openrelayproject",
        credential: "openrelayproject",
      },
      {
        urls: "turn:openrelay.metered.ca:443?transport=tcp",
        username: "openrelayproject",
        credential: "openrelayproject",
      },
      {
        urls: "turns:openrelay.metered.ca:443?transport=tcp",
        username: "openrelayproject",
        credential: "openrelayproject",
      },
      {
        urls: "turns:openrelay.metered.ca:5349?transport=tcp",
        username: "openrelayproject",
        credential: "openrelayproject",
      },
    ];

    return c.json({ success: true, iceServers });
  } catch (err: any) {
    return c.json(
      {
        success: false,
        error: "Failed to generate TURN credentials",
      },
      500
    );
  }
});

// WebSocket Entrypoint: Upgrades connection and forwards directly to the corresponding Room DO
app.get("/ws/room/:code", async (c) => {
  const ip = getClientKey(c);
  const code = c.req.param("code");
  const normalizedCode = normalizeRoomCode(code);
  const sessionId = c.req.query("sessionId");

  if (!normalizedCode || !isIdentifier(sessionId)) {
    if (!checkRateLimit(`invalid-ws:${ip}`, 10)) return tooManyRequests(c);
    return c.text("Invalid room or session parameter.", 400);
  }
  if (!allowAdmission("ws", ip, normalizedCode, sessionId, roomCapacity("meet", c.env))) {
    return c.text("Too many connection attempts. Please slow down.", 429, { "Retry-After": "60" });
  }

  // Resolve target DO instance
  const id = c.env.ROOM_DO.idFromName(normalizedCode);
  const stub = c.env.ROOM_DO.get(id);

  // Forward raw HTTP upgrade request to the DO fetch
  return stub.fetch(c.req.raw);
});

export default app;

// Export Durable Objects Classes for Cloudflare registration
export { RoomDO } from "./room-do";
export { MatchmakingDO } from "./matchmaking-do";
