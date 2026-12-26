# API Endpoint Specification

All HTTP endpoints are hosted by the Cloudflare Worker and routed using the Hono framework.

---

## 1. Room Creation

### `POST /api/room/create`
Creates one room. Only timed rooms support open matchmaking. Timed durations are whole minutes from 15 through 120, defaulting to 30. The other modes use 120 minutes. Save the returned `hostKey` in the creator client and keep it out of student invites.

#### Request Body
```json
{
  "type": "timed" | "p2p" | "meet",
  "visibility": "private" | "open",
  "expiresInMinutes": 30
}
```

#### Response (200 OK)
```json
{
  "success": true,
  "roomCode": "AB3D7K9M",
  "internalRoomId": "8f8b88a9-51b8-4c91-a5ee-bc549f69742e",
  "salt": "a1b2c3d4e5f6g7h8",
  "expiresAt": "2026-08-18T23:29:09.000Z"
}
```

#### Response Errors
- `400` indicates an invalid type, visibility, code or duration.
- `409` indicates a room code conflict.
- `429` indicates the five creations per IP per minute limit.

---

## 2. Room Join Authorization

### `POST /api/room/join`
Send the room code in the body and the tab session ID in `X-Session-ID`. Use the same ID as the `sessionId` query parameter when opening `/ws/room/:code`. Eligibility does not reserve a seat. The room checks capacity again at upgrade and recognizes an active session reconnecting.

### Shared addresses

The Worker uses separate 60-second windows per route, IP and isolate. The default Meet capacity is 60 including the host.

| Route | Attempts per session | Distinct room codes per IP | Requests admitted per IP |
|---|---:|---:|---:|
| HTTP join | 20 | 20 | 240 |
| WebSocket | 10 | 10 | 180 |

The aggregate budgets scale with configured Meet capacity, using four checks and three upgrades per seat with the individual limit as a minimum. Rejected retries do not consume classmates’ slots. Legacy HTTP checks without a session header still use the address and code quotas. A 429 response includes `Retry-After: 60`. Invalid inputs have separate address limits.

#### Request Body
```json
{
  "roomCode": "AB3D7K9M"
}
```

#### Response (200 OK)
```json
{
  "success": true,
  "internalRoomId": "8f8b88a9-51b8-4c91-a5ee-bc549f69742e",
  "type": "timed" | "p2p" | "meet",
  "expiresAt": "2026-08-18T23:29:09.000Z",
  "salt": "a1b2c3d4e5f6g7h8",
  "participantCount": 3
}
```

#### Response Errors
- `404 Not Found`: Room code does not exist, was nuked, or has expired.
- `400` indicates an invalid room code or session identifier.
- `403` indicates a full room. Default capacities are 12 for P2P, 50 for timed chat and 60 for Meet.
- `429` indicates a temporary rate limit.
- `503` indicates a room lookup failure.

---

## 3. Random Chat Matchmaking

### `GET /api/matchmake`
Finds an available open timed room.

#### Request Headers
The browser sends its tab identifier in `X-Session-ID`. The browser coordinates active room entry across tabs. The matching route limits polling by address.

#### Response (200 OK)
```json
{
  "success": true,
  "roomCode": "AB3D7K9M",
  "internalRoomId": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "salt": "z9y8x7w6v5u4t3s2"
}
```

#### Response (202 Accepted)
Returned when no matches are immediately available on the shard. The client should retry or wait.
```json
{
  "success": false,
  "status": "waiting",
  "message": "No open chats are currently waiting. Create a room or wait for one to open."
}
```
