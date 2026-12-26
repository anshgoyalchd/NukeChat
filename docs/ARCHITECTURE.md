# Architecture

## From invite to live room

1. [main.tsx](../frontend/src/main.tsx) mounts the React client. [App.tsx](../frontend/src/App.tsx) handles invites, identity and the active room. Cooperating tabs serialize entry with Web Locks where available and observe storage events.
2. The client uses the Worker origin directly. Same-origin HTTP callers can also use the Pages function under `frontend/functions/api`, which passes the original request through a Worker service binding. [The Worker](../backend/src/index.ts) uses Hono to validate the request, normalize the code and select a Durable Object. HTTP checks report eligibility. The object checks capacity again during WebSocket admission.
3. [ActiveRoom](../frontend/src/components/ActiveRoom.tsx) connects [the socket](../frontend/src/hooks/useWebSocket.ts) and routes messages to the selected UI. Each tab has a private session identifier. The server assigns public participant IDs. A replacement connection gets a new generation so delayed events from its predecessor cannot remove it. The creator supplies a separate host key.
4. Deadlines and votes end the room. A participant can reconnect during a 10-second grace period. An empty room can persist for another five minutes within the original deadline. A strict majority removes live room tables and closes sockets. See [cleanup boundaries](../SECURITY.md).

## Room state

[RoomDO](../backend/src/room-do.ts) owns SQLite initialization, additive upgrades and alarms. Use the SQL in that file as the authoritative schema.

| Table | Responsibility |
| --- | --- |
| room | Internal ID, public code, type, visibility, deadline, empty-room timeout, salt and host state |
| participants | Session identifier, public ID, socket generation, display details and activity |
| messages | Timed ciphertext and nonce keyed by message ID. A join replays up to 50 recent entries in order. |
| nuke_votes | One vote per participant. Only active participants count. |

[MatchmakingDO](../backend/src/matchmaking-do.ts) stores open timed rooms in a separate SQLite table per shard. It rotates through batches of six and shuffles each batch. The Worker checks the internal ID, availability and visibility against the current room. Delayed removal cannot unregister a new room reusing the code.

## Transport choices

- Timed rooms use browser Web Crypto and the room socket. [Shared types](../shared/types.ts) and [room codes](../shared/room-code.ts) are used on both sides.
- [P2P](../frontend/src/hooks/useWebRTC.ts) opens a mesh of WebRTC DataChannels. A file offer announces size and checksum. On request the sender streams 32 KiB chunks with a length-prefixed file ID and a little-endian chunk index. The receiver buffers chunks in [IndexedDB](../frontend/src/utils/db.ts), checks completeness and verifies supplied checksums. Legacy offers may omit checksums. The signaling service can relay text and offers.
- [Meet](../frontend/src/hooks/useLocalMeet.ts) sends presenter media to viewers over individual WebRTC connections. Signaling and Q&A use the room transport. ICE may use STUN or TURN. A common public address does not guarantee connectivity or enough presenter bandwidth.
- [The LAN host](../offline-meet/server/host-daemon.cjs) keeps its own in-memory room registry. It serves the main build when present and otherwise the [standalone client](../offline-meet/client/src/App.tsx). QR exchange and same-origin tab messaging support local pairing. Network transitions depend on device and router behavior.

## Build and offline use

Vite bundles the main UI and lazy room chunks. The sitemap, prerender and optional IndexNow scripts read the same [blog data](../frontend/src/blog/posts.ts). The build writes routes and a precache manifest under `frontend/dist`. The service worker keeps API, WebSocket and third-party requests out of its page cache. A cached UI alone cannot restore the cloud service.
