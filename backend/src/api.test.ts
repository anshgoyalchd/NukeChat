import { describe, expect, it, vi } from "vitest";
import app from "./index";
import { checkRateLimit } from "./rate-limiter";

// Exercise the real Hono router. Keep each test's rate bucket and object state independent.
let serial = 0;
function fixture(registrationFailure?: "reject" | "unavailable") {
  const ip = "fixture-" + serial++;
  const rooms = new Map<string, any>();
  const registrations = new Map<string, any>();
  const stub = (fn: (id: string, req: Request) => Promise<Response>) => ({
    idFromName: (id: string) => id, get: (id: string) => ({ fetch: (req: Request) => fn(id, req) }),
  });
  const env = {
    NUM_MATCHMAKING_SHARDS: "1",
    ROOM_DO: stub(async (id, req) => {
      const path = new URL(req.url).pathname;
      if (path === "/internal-cancel-create") {
        const data: any = await req.json();
        if (rooms.get(id)?.internalRoomId === data.internalRoomId) rooms.delete(id);
        return Response.json({success:true});
      }
      if (path === "/internal-create") {
        if (rooms.has(id)) return Response.json({success:false}, {status:409});
        rooms.set(id, { ...await req.json() as object, participantCount: 0 });
        return Response.json({success:true});
      }
      if (path === "/internal-sync") {
        const data: any = await req.json();
        if (rooms.has(id) && data.hostKey !== rooms.get(id).hostKey) {
          return Response.json({success:false}, {status:403});
        }
        rooms.set(id, data);
        return Response.json({...data, success:true, hostId:null});
      }
      if (!rooms.has(id)) return new Response("missing", {status:404});
      return Response.json({success:true, ...rooms.get(id)});
    }),
    MATCHMAKING_DO: stub(async (_, req) => {
      const path = new URL(req.url).pathname;
      if (path === "/pop") {
        const options = Array.from(registrations.values());
        return options.length ? Response.json({...options[0], candidates:options}) : new Response(null, {status:404});
      }
      const data: any = await req.json();
      if (path === "/register") {
        if (registrationFailure === "reject") return new Response(null,{status:503});
        if (registrationFailure === "unavailable") throw new Error("fixture temporarily offline");
        registrations.set(data.roomCode, data);
      }
      if (path === "/remove") registrations.delete(data.roomCode);
      return Response.json({success:true});
    }),
  };
  const call = async (path: string, body?: unknown) => {
    const result = await app.request("/api/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {"Content-Type":"application/json", "CF-Connecting-IP":ip},
      body: typeof body === "string" ? body : JSON.stringify(body),
    }, env as any);
    return {status:result.status, data:await result.json().catch(()=>null) as any};
  };
  return {rooms, registrations, call, env};
}

describe("room API contracts", () => {
  it.each(["join","ws"])("isolates repeated %s attempts while allowing another student", async route => {
    const {env, rooms} = fixture();
    rooms.set("TEST1234", { type: "meet", participantCount: 1 });
    const headers = { "CF-Connecting-IP": "school-" + route, Origin: "http://localhost:5173" };
    const request = (session: string, code = "test-1234") => route === "join"
      ? app.request("/api/room/join", {
          method: "POST", headers: { ...headers, "X-Session-ID": session },
          body: JSON.stringify({roomCode:code}),
        }, env as any)
      : app.request("/ws/room/" + code + "?sessionId=" + session, { headers }, env as any);
    const count = route === "join" ? 20 : 10;
    for (let i = 0; i < count; i++) expect((await request("first")).status).toBe(200);
    const blocked = await request("first", "TEST1234");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBe("60");
    if (route === "join") expect(blocked.headers.get("Access-Control-Expose-Headers")).toContain("Retry-After");
    expect((await request("second")).status).toBe(200);
  });
  it.each(["reject","unavailable"] as const)("cancels an unpublished open room on %s",async failure=>{
    const {call,rooms} = fixture(failure);
    expect((await call("room/create",{visibility:"open"})).status).toBe(503);
    expect(rooms.size).toBe(0);
  });
  it("supplies a bounded retry interval when the API is busy", async()=>{
    const {env} = fixture();
    const request = () => app.request("/api/room/create", {method:"POST",headers:{"CF-Connecting-IP":"retry-fixture"},body:"{}"},env as any);
    for(let i=0;i<5;i++) expect((await request()).status).toBe(200);
    const limited=await request();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
  });
  it.each([0, -1, 14, 121, 30.5, "30m", "not a number", null, true])("rejects duration %j before writing", async duration => {
    const {call, rooms} = fixture();
    expect((await call("room/create", {expiresInMinutes:duration})).status).toBe(400);
    expect(rooms.size).toBe(0);
  });
  it.each([15,30,60,120])("round-trips a %i minute room", async duration => {
    const {call} = fixture();
    const start = Date.now();
    const {data} = await call("room/create", {expiresInMinutes:duration});
    expect(data.roomCode).toMatch(/^[A-Z2-9]{8}$/);
    expect(Date.parse(data.expiresAt) - start).toBeGreaterThanOrEqual(duration * 60000);
    const joined = (await call("room/join", {roomCode:data.roomCode.toLowerCase()})).data;
    expect(joined).toMatchObject({success:true, type:"timed", expiresAt:data.expiresAt, salt:data.salt});
    expect(joined).not.toHaveProperty("hostKey");
  });
  it.each(["{", "null", "[]", "false"])("rejects malformed or non-object JSON %s", async body => {
    const {call,rooms} = fixture();
    expect((await call("room/create", body)).status).toBe(400);
    expect(rooms.size).toBe(0);
  });
  it.each([123456, ["ABCDEF12"], {}, "A123456", "  "])("rejects invalid join code %j", async roomCode => {
    expect((await fixture().call("room/join", {roomCode})).status).toBe(400);
  });
  it("round-trips grouped codes and preserves room identity on duplicate creation", async () => {
    const {call} = fixture();
    const {data} = await call("room/create", {publicCode:"abcd-1234"});
    expect(data.roomCode).toBe("ABCD1234");
    expect((await call("room/join", {roomCode:"ABCD-1234"})).data.internalRoomId).toBe(data.internalRoomId);
    expect((await call("room/create", {publicCode:"ABCD1234"})).status).toBe(409);
  });
  it("leaves missing rooms absent on rejoin, even with a cached creator key", async () => {
    const {call,rooms} = fixture();
    expect((await call("room/join", {roomCode:"123456", hostKey:"test-host"})).status).toBe(404);
    expect(rooms.size).toBe(0);
  });
  it("publishes only valid offline Meet data and returns the authoritative sync result", async () => {
    const {call,rooms} = fixture();
    const body = {roomCode:"123456", hostKey:"fixture", hostId:"test-host", expiresAt:Date.now()+600000};
    expect((await call("room/sync", {...body, type:"timed"})).status).toBe(400);
    expect((await call("room/sync", {...body, expiresAt:0})).status).toBe(400);
    expect((await call("room/sync", body)).data.hostId).toBeNull();
    expect(rooms.get(body.roomCode).expiresAt).toBe(new Date(body.expiresAt).toISOString());
    expect((await call("room/sync", {...body, hostKey:"different"})).status).toBe(403);
  });
  it("retains temporarily full registrations and samples other candidates in the same shard", async () => {
    const {call,rooms} = fixture();
    const first = (await call("room/create", {visibility:"open"})).data;
    const second = (await call("room/create", {visibility:"open"})).data;
    rooms.get(first.roomCode).participantCount = 50;
    expect((await call("matchmake")).data.roomCode).toBe(second.roomCode);
    rooms.get(first.roomCode).participantCount = 49;
    rooms.delete(second.roomCode);
    expect((await call("matchmake")).data.roomCode).toBe(first.roomCode);
  });
  it("ignores stale registrations after a code is reused", async () => {
    const {call,rooms} = fixture();
    const {data} = await call("room/create", {visibility:"open"});
    rooms.delete(data.roomCode);
    await call("room/create", {publicCode:data.roomCode,visibility:"private"});
    expect((await call("matchmake")).status).toBe(202);
  });
  it("resets a fixed rate window exactly at its boundary", () => {
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(100);
      expect(checkRateLimit("clock",1,50)).toBe(true);
      clock.mockReturnValue(149);
      expect(checkRateLimit("clock",1,50)).toBe(false);
      clock.mockReturnValue(150);
      expect(checkRateLimit("clock",1,50)).toBe(true);
    } finally { clock.mockRestore(); }
  });
});
