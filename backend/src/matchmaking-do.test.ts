import { createRequire } from "node:module";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MatchmakingDO } from "./matchmaking-do";

const sqlite: typeof import("node:sqlite") = createRequire(import.meta.url)("node:sqlite");
let database: import("node:sqlite").DatabaseSync;
let shard: MatchmakingDO;

beforeEach(() => {
  database = new sqlite.DatabaseSync(":memory:");
  const sql = {
    exec: (query: string, ...args: import("node:sqlite").SQLInputValue[]) => database.prepare(query).all(...args),
  };
  shard = new MatchmakingDO({ storage: { sql } } as unknown as DurableObjectState, {});
});
afterEach(() => database.close());

function request(path: string, data?: object) {
  return shard.fetch(new Request("http://shard/" + path, { method: "POST", body: JSON.stringify(data) }));
}
function register(roomCode: string, internalRoomId = roomCode, lifetime = 60_000) {
  return request("register", {
    roomCode, internalRoomId, salt: "fixture", expiresAt: new Date(Date.now() + lifetime).toISOString(),
  });
}
async function sample() {
  const response = await request("pop");
  expect(response.status).toBe(200);
  const { candidates } = await response.json() as { candidates: {internalRoomId: string}[] };
  return candidates.map(c => c.internalRoomId);
}

it("visits all 13 registrations in three bounded samples without duplicate candidates", async () => {
  const ids = Array.from({ length: 13 }, (_, i) => String(i));
  for (const id of ids) await register(id);
  const seen = new Set<string>();
  for (let round = 0; round < 3; round++) {
    const batch = await sample();
    expect(batch).toHaveLength(6);
    expect(new Set(batch).size).toBe(6);
    batch.forEach(id => seen.add(id));
  }
  expect(seen).toEqual(new Set(ids));
});

it("wraps on a short shard and protects reused room codes from delayed cleanup", async () => {
  await register("one", "expired", -1);
  await register("two", "previous");
  expect(await sample()).toEqual(["previous"]);
  await register("two", "current");
  await request("remove", { roomCode: "two", internalRoomId: "previous" });
  expect(await sample()).toEqual(["current"]);
  expect(await sample()).toEqual(["current"]);
  await request("remove", { roomCode: "two", internalRoomId: "current" });
  expect((await request("pop")).status).toBe(404);
});
