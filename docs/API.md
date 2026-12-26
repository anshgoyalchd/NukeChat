# Room API

Use the [Worker](https://nuke-chat-backend.ansh-goyalchd.workers.dev) or `http://localhost:8787`. Send JSON objects with `Content-Type: application/json`. The app is accountless. Use a unique session ID per tab, keep it across reconnects and share only the attendee invite. Creator keys grant presenter rights.

## HTTP routes

The Pages site also accepts same-origin `/api/*` requests through a [Pages Function](../frontend/functions/api/[[path]].js) bound to the room Worker. WebSocket clients connect directly to the Worker.

| Method and path | Request | Success |
| --- | --- | --- |
| GET /api/ping | No body | 200 with `ok` and millisecond `timestamp` |
| POST /api/room/create | Optional `type`, `visibility`, `expiresInMinutes`, `publicCode`, `hostKey` | 200 with `success`, `roomCode`, `internalRoomId`, `salt`, `expiresAt` and private `hostKey` |
| POST /api/room/join | `roomCode` and optional `X-Session-ID` header | 200 with room code, internal ID, type, expiry, salt and participant count. A check does not reserve a seat. |
| POST /api/room/leave | `roomCode` and `sessionId` | 200 with `success: true` |
| POST /api/room/sync | Meet code in `roomCode`, creator `hostKey`, optional `hostId`, `type` and `expiresAt` | 200 with code, type, expiry, salt and host ID. Existing rooms require the matching creator key. |
| GET /api/matchmake | No body | 200 with an open timed room, internal ID, salt and expiry. 202 with `status: "waiting"` if no match was found. |
| GET /api/ice-servers | No body | 200 with `success` and `iceServers`. Treat returned credentials as temporary. |

Create a private classroom with `{"type":"meet"}`. Pass its code back as `{"roomCode":"AB3D7K9M"}` for eligibility. Accepted code formats are defined in [room-code.ts](../shared/room-code.ts). Session identifiers and host keys must be nonblank strings of at most 128 characters.

Timed rooms default to 30 minutes and private visibility. Only timed rooms support `open`. The API accepts 15 through 120 whole minutes. Meet and P2P rooms use 120 minutes. Sync accepts an ISO date or epoch milliseconds for a future deadline capped at two hours.

For HTTP errors inspect the status and optional JSON `error`. Invalid inputs return 400. A full room or a denied host claim can return 403, a missing room 404 and a conflicting code 409. Internal failures use 500 or 503. Keep saved sessions on transient errors.

## Shared addresses

The Worker uses separate 60-second windows by route, IP and isolate. At the default 60 Meet seats the following limits apply.

| Route | Attempts per session | Different room codes per address | Total per address |
| --- | ---: | ---: | ---: |
| Join | 20 | 20 | 240 |
| WebSocket | 10 | 10 | 180 |

The totals scale at four checks and three upgrades per configured Meet seat, bounded below by each session limit. Legacy headerless HTTP joins share the aggregate and code limits. Creation, sync and matchmaking allow 5, 10 and 30 requests per address per minute respectively. A 429 response carries `Retry-After: 60`.

## WebSocket

Open `/ws/room/:code` using wss in production. Include `sessionId` matching the join header, `identity`, `avatar` and, only for the creator, `hostKey`. URL-encode each value. Never log the connection URL.

Use JSON envelopes with `type` and `payload`. The server determines the public sender ID and timestamp from the connection. Frames over 65,536 bytes close the socket. See [shared contracts](../shared/types.ts) and [room handlers](../backend/src/room-do.ts).

- `ROOM_JOINED` carries participants and host ID. The joining socket receives `selfPublicId`. Timed clients also receive `HISTORY`. Apply `PEER_LEFT` and `HOST_CHANGED` to the current roster.
- `MESSAGE_SENT` requires `messageId`, plus `nonce` and `ciphertext` for timed rooms or `text` for Meet. Listen for `MESSAGE_BROADCAST`.
- `SIGNAL` takes a public `targetId` and a `signal` object. P2P files travel over DataChannels. See [transports](ARCHITECTURE.md#transport-choices).
- `HEARTBEAT` receives `PONG`. Send `ROOM_LEFT` to leave. A `NUKE_VOTE_CAST` update includes `votesCount` and `neededVotes`. The terminal events are `ROOM_NUKED` and `ROOM_EXPIRED`.

## Local Meet

The [LAN daemon](../offline-meet/server/host-daemon.cjs) has its own create, join, WebSocket and ICE routes. Discovery uses `GET /api/discover`. Check the roster with `GET /api/room/status?room=CODE` or `GET /api/room/status/CODE`. Local state lasts only for the daemon process.
