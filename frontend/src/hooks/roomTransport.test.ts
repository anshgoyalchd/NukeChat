import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { useWebRTC } from "./useWebRTC";
import { useWebSocket } from "./useWebSocket";
import { deleteSenderFiles, getFileChunks, storeChunk } from "../utils/db";

// One hook mount. Run effects only after registration, as React does.
const effects: Array<() => void | (() => void)> = [];
const cleanups: Array<() => void> = [];
vi.mock("react", () => ({
  useRef: (current: unknown) => ({ current }),
  useCallback: (fn: unknown) => fn,
  useState: (value: unknown) => [value, (next: any) => {
    value = typeof next === "function" ? next(value) : next;
  }],
  useEffect: (fn: () => void) => effects.push(fn),
}));
vi.mock("../utils/db", () => ({
  storeFileMetadata: vi.fn(async () => {}),
  storeChunk: vi.fn(async () => {}),
  getFileChunks: vi.fn(async () => [new ArrayBuffer(32768), new ArrayBuffer(1)]),
  deleteSenderFiles: vi.fn(async () => {}),
}));

function mount() {
  for (const effect of effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  }
}

const channels: any[] = [];
class Peer {
  signalingState = "stable";
  createDataChannel() {
    const dc = {
      readyState: "open", send: vi.fn(), close: vi.fn(), bufferedAmount: 0,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    };
    channels.push(dc);
    return dc;
  }
  createOffer = async () => ({ type: "offer" });
  setLocalDescription = async () => {};
  close = vi.fn();
}
const roster = ["A", "B", "C"].map(id => ({ id, identity: id, avatar: "" }));
function peer(privateId: string, publicId: string) {
  const sendMessage = vi.fn();
  const onFileReceived = vi.fn();
  const onTextReceived = vi.fn();
  const onPeerDisconnected = vi.fn();
  const rtc = useWebRTC({
    sessionId: privateId, selfPublicId: publicId, roomCode: "ROOM0001",
    sendMessage, onFileReceived, onTextReceived, onPeerDisconnected, onFileOffered: vi.fn(), iceServers: [],
  });
  mount();
  rtc.handleRoomJoined(publicId, publicId, "", roster);
  return { rtc, sendMessage, onFileReceived, onTextReceived, onPeerDisconnected };
}
function chunk(index: number, size: number) {
  const packet = new Uint8Array(size + 6);
  packet.set([1, "f".charCodeAt(0)]);
  new DataView(packet.buffer).setUint32(2, index, true);
  return { data: packet.buffer };
}
const sockets: Socket[] = [];
class Socket {
  static OPEN = 1;
  readyState = 1;
  send = vi.fn();
  close = vi.fn();
  onopen!: () => void;
  onclose!: (event: {code: number}) => void;
  onmessage!: (event: {data: string}) => void;
  constructor(public url: string) { sockets.push(this); }
  join(id: string) {
    this.onopen();
    this.onmessage({ data: JSON.stringify({ type: "ROOM_JOINED", senderId: id, payload: { selfPublicId: id } }) });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("localStorage", { getItem: () => "saved-for-creator" });
  vi.stubGlobal("sessionStorage", { getItem: () => null });
});
afterEach(() => {
  cleanups.splice(0).forEach(f => f());
  sockets.length = channels.length = 0;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("P2P mesh", () => {
  it("offers the same SHA-256 checksum to current peers and late arrivals", async () => {
    const { rtc } = peer("private", "C");
    await rtc.sendP2PFile(new File(["checksum fixture"], "test.txt"));
    const expected = createHash("sha256").update("checksum fixture").digest("hex");
    expect(JSON.parse(channels[0].send.mock.calls[0][0]).payload.hash).toBe(expected);
    rtc.handleRoomJoined("0", "0", "", [...roster, { id: "0", identity: "0", avatar: "" }]);
    const catalog = JSON.parse(channels[2].send.mock.calls[0][0]);
    expect(catalog.type).toBe("FILE_CATALOG");
    expect(catalog.payload[0].hash).toBe(expected);
  });
  it("withholds a same-size corrupt file and verifies a subsequent retry", async () => {
    const { rtc, onFileReceived } = peer("private", "C");
    const [a] = channels;
    const hash = createHash("sha256").update(new Uint8Array(32769)).digest("hex");
    await a.onmessage({ data: JSON.stringify({ type: "FILE_OFFER", payload: {
      fileId: "f", size: 32769, totalChunks: 2, name: "test.bin", mimeType: "", hash,
    } }) });
    vi.mocked(getFileChunks).mockResolvedValueOnce([new ArrayBuffer(32768), Uint8Array.of(1).buffer]);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(rtc.requestP2PFile("f", "A")).toBe(true);
      await a.onmessage(chunk(0, 32768));
      await a.onmessage(chunk(1, 1));
      expect(onFileReceived).toHaveBeenCalledTimes(attempt);
    }
    const result = onFileReceived.mock.calls[0][0];
    expect(result.checksumVerified).toBe(true);
    URL.revokeObjectURL(result.blobUrl);
  });
  it("does not treat a malformed checksum as a legacy offer", async () => {
    const { rtc } = peer("private", "C");
    await channels[0].onmessage({ data: JSON.stringify({ type: "FILE_OFFER", payload: {
      fileId: "bad", size: 0, totalChunks: 0, name: "test.bin", mimeType: "", hash: "invalid",
    } }) });
    expect(rtc.requestP2PFile("bad", "A")).toBe(false);
  });
  it("replays a large multilingual conversation in order within a 64 KiB channel limit", () => {
    const { rtc } = peer("C", "C");
    const sent = Array.from({ length: 16 }, (_,i) =>
      rtc.sendP2PText(String(i) + "語".repeat(7500), "C", ""));
    rtc.handleRoomJoined("A","A","",roster);
    const frames = channels[channels.length - 1].send.mock.calls.map(([frame]: [string]) => frame);
    const history = frames.map((frame:string) => JSON.parse(frame)).filter((f:any) => f.type === "CHAT_HISTORY");
    expect(history.flatMap((f:any) => f.payload.map((m:any)=>m.messageId))).toEqual(sent);
    expect(frames.every((frame:string) => new TextEncoder().encode(frame).length <= 65536)).toBe(true);
  });
  it("pauses a busy replay, resumes in order and excludes new live traffic", () => {
    const { rtc } = peer("C", "C");
    const ids = Array.from({ length: 100 }, (_, i) => rtc.sendP2PText(i + "語".repeat(7500), "C", ""));
    const create = Peer.prototype.createDataChannel;
    const stub = vi.spyOn(Peer.prototype, "createDataChannel").mockImplementationOnce(function(this: Peer) {
      const dc = create.call(this);
      dc.send.mockImplementation((data: string) => { dc.bufferedAmount += new TextEncoder().encode(data).length; });
      return dc;
    });
    rtc.handleRoomJoined("A", "A", "", roster);
    stub.mockRestore();
    const dc = channels[channels.length - 1];
    expect(dc.bufferedAmount).toBeGreaterThan(256 * 1024);
    expect(dc.addEventListener).toHaveBeenCalledWith("bufferedamountlow", expect.any(Function), { once: true });
    rtc.sendP2PText("new live text", "C", "");
    let drains = 0;
    while (drains < dc.addEventListener.mock.calls.length / 2 && drains < 20) {
      expect(dc.bufferedAmount).toBeLessThanOrEqual(320 * 1024);
      dc.bufferedAmount = 0;
      dc.addEventListener.mock.calls[2 * drains++][1]();
    }
    expect(drains).toBeGreaterThan(1);
    const replay = dc.send.mock.calls.map(([f]: [string]) => JSON.parse(f)).filter((f: any) => f.type === "CHAT_HISTORY");
    expect(replay.flatMap((f: any) => f.payload.map((m: any) => m.messageId))).toEqual(ids);
  });
  it.each(["bufferedamountlow", "close"])("wakes a paused file sender on %s without polling", async event => {
    const reads = vi.fn();
    vi.stubGlobal("FileReader", class { readAsArrayBuffer = reads; });
    const { rtc } = peer("private", "C");
    const offer = await rtc.sendP2PFile(new File(["fixture"], "sample.txt"));
    const dc = channels[0];
    dc.bufferedAmount = 300 * 1024;
    await dc.onmessage({ data: JSON.stringify({ type: "FILE_REQUEST", payload: { fileId: offer!.fileId } }) });
    await vi.advanceTimersByTimeAsync(200);
    expect(reads).not.toHaveBeenCalled();
    if (event === "close") dc.readyState = "closed";
    dc.bufferedAmount = 0;
    const wake = dc.addEventListener.mock.calls.find(([name]: [string]) => name === event)[1];
    wake();
    expect(reads).toHaveBeenCalledTimes(event === "close" ? 0 : 1);
    expect(dc.removeEventListener).toHaveBeenCalledWith("close", wake);
    expect(dc.removeEventListener).toHaveBeenCalledWith("bufferedamountlow", wake);
  });

  it.each([[104857600,true],[104857601,false],[-1,false]] as const)(
    "checks the file offer boundary at %i bytes without allocating the file", async (size,allowed)=>{
      const {rtc} = peer("C","C");
      await channels[0].onmessage({data:JSON.stringify({type:"FILE_OFFER",payload:{
        fileId:"f",name:"large.bin",size,totalChunks:Math.ceil(size/32768),mimeType:"",
      }})});
      expect(rtc.requestP2PFile("f","A")).toBe(allowed);
    });
  it("elects exactly one initiator for each of three pairs using public IDs", async () => {
    const peers = roster.map(({id}, i) => peer("private-" + i, id));
    await vi.advanceTimersByTimeAsync(0);
    expect(peers.map(p => p.sendMessage.mock.calls.map(([, msg]) => msg.targetId)))
      .toEqual([[], ["A"], ["A", "B"]]);
  });
  it("never counts duplicate, out of range, or wrong-peer chunks toward completion", async () => {
    const { rtc, onFileReceived } = peer("C", "C");
    const [a, b] = channels;
    await a.onmessage({ data: JSON.stringify({ type: "FILE_OFFER", payload: {
      fileId: "f", size: 32769, totalChunks: 2, name: "fixture.bin", mimeType: "",
    } }) });
    expect(rtc.requestP2PFile("f", "A")).toBe(true);
    await b.onmessage(chunk(0, 32768));
    await a.onmessage(chunk(2, 1));
    await a.onmessage(chunk(0, 1));
    await Promise.all([a.onmessage(chunk(0, 32768)), a.onmessage(chunk(0, 32768))]);
    expect(onFileReceived).not.toHaveBeenCalled();
    expect(storeChunk).toHaveBeenCalledTimes(1);
    await a.onmessage(chunk(1, 1));
    expect(getFileChunks).toHaveBeenCalledTimes(1);
    expect(onFileReceived).toHaveBeenCalledOnce();
    URL.revokeObjectURL(onFileReceived.mock.calls[0][0].blobUrl);
  });
  it("drops stale peer callbacks after a roster change", async () => {
    const { rtc, onTextReceived } = peer("C", "C");
    const late = channels[0].onmessage;
    rtc.handlePeerLeft("A");
    await late({ data: JSON.stringify({ type: "TEXT", messageId: "late", text: "late" }) });
    expect(onTextReceived).not.toHaveBeenCalled();
  });
  it("preserves a reconnecting peer's history across a new roster and cleans up on departure", async () => {
    const { rtc, onPeerDisconnected } = peer("private", "C");
    await channels[0].onmessage({ data: JSON.stringify({ type: "TEXT", messageId: "first", text: "hello" }) });
    const withNew = [...roster.slice(1), { id: "D", identity: "D", avatar: "" }];
    rtc.handleRoomJoined("D", "D", "", withNew, undefined, ["A"]);
    expect(onPeerDisconnected).not.toHaveBeenCalled();
    expect(deleteSenderFiles).not.toHaveBeenCalled();
    rtc.handleRoomJoined("A", "A", "", [roster[0], ...withNew]);
    const history = JSON.parse(channels[2].send.mock.calls[0][0]);
    expect(history.payload[0]).toMatchObject({ messageId: "first", senderId: "A", text: "hello" });
    rtc.handlePeerLeft("A");
    expect(onPeerDisconnected).toHaveBeenCalledWith("A");
    expect(deleteSenderFiles).toHaveBeenCalledWith("A");
    rtc.handleRoomJoined("A", "A", "", [roster[0], ...withNew]);
    expect(channels[3].send).not.toHaveBeenCalled();
  });
  it("accepts zero byte offers without a zero total progress bar", async () => {
    const { rtc, onFileReceived } = peer("private", "C");
    await channels[0].onmessage({ data: JSON.stringify({ type: "FILE_OFFER", payload: {
      fileId: "empty", size: 0, totalChunks: 0, name: "empty.bin", mimeType: "",
    } }) });
    expect(rtc.requestP2PFile("empty", "A")).toBe(true);
    expect(onFileReceived.mock.calls[0][0]).toMatchObject({ size: 0, senderId: "A", checksumVerified: false });
    expect(channels[0].send).not.toHaveBeenCalled();
    URL.revokeObjectURL(onFileReceived.mock.calls[0][0].blobUrl);
  });
  it("allows a retry if a chunk transaction aborts", async () => {
    const { rtc, onFileReceived } = peer("C", "C");
    const [a] = channels;
    await a.onmessage({ data: JSON.stringify({ type: "FILE_OFFER", payload: {
      fileId: "f", size: 32769, totalChunks: 2, name: "fixture.bin", mimeType: "",
    } }) });
    expect(rtc.requestP2PFile("f", "A")).toBe(true);
    vi.mocked(storeChunk).mockRejectedValueOnce(new Error("storage aborted"));
    await a.onmessage(chunk(0, 32768));
    await a.onmessage(chunk(1, 1));
    expect(onFileReceived).not.toHaveBeenCalled();
    expect(rtc.requestP2PFile("f", "A")).toBe(true);
    await a.onmessage(chunk(1, 1));
    await a.onmessage(chunk(0, 32768));
    expect(onFileReceived).toHaveBeenCalledOnce();
    URL.revokeObjectURL(onFileReceived.mock.calls[0][0].blobUrl);
  });
});

function connect(extra: Partial<Parameters<typeof useWebSocket>[0]> = {}) {
  const result = useWebSocket({
    roomCode: "ROOM0001", sessionId: "private", identityName: "Panda", avatarUrl: "",
    onMessageReceived: vi.fn(), onRoomNuked: vi.fn(), onRoomExpired: vi.fn(), backendUrl: "http://localhost",
    ...extra,
  });
  mount();
  return result;
}
describe("socket identity and teardown", () => {
  it("only attaches host credentials for the explicit creator tab", () => {
    connect();
    expect(sockets[0].url).not.toContain("hostKey=");
  });
  it("adopts a new public ID and ignores late close events from the old connection", async () => {
    const client = connect();
    sockets[0].join("A");
    const late = sockets[0].onclose;
    client.reconnect();
    sockets[1].join("B");
    late({ code: 1006 });
    client.sendMessage("SIGNAL", { targetId: "C" });
    expect(JSON.parse(sockets[1].send.mock.lastCall![0])).toMatchObject({ type: "SIGNAL", senderId: "B" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(sockets).toHaveLength(2);
  });
  it("sends an initial heartbeat and stops sending after close", async () => {
    connect();
    const socket = sockets[0];
    socket.join("A");
    expect(JSON.parse(socket.send.mock.calls[0][0]).type).toBe("HEARTBEAT");
    await vi.advanceTimersByTimeAsync(40000);
    expect(socket.send).toHaveBeenCalledTimes(2);
    socket.onclose({ code: 1000 });
    await vi.advanceTimersByTimeAsync(40000);
    expect(socket.send).toHaveBeenCalledTimes(2);
  });
  it("keeps online Meet signals off the local fallback and routes offline signals only to their target", () => {
    const postMessage = vi.fn();
    let bc!: { onmessage: (event: any) => void };
    vi.stubGlobal("BroadcastChannel", class {
      postMessage = postMessage;
      close = vi.fn();
      onmessage!: (event: any) => void;
      constructor() { bc = this; }
    });
    const onMessageReceived = vi.fn();
    const client = connect({ isMeet: true, onMessageReceived });
    sockets[0].join("A");
    client.sendMessage("SIGNAL", { targetId: "B" });
    expect(postMessage).not.toHaveBeenCalled();
    onMessageReceived.mockClear();
    const signal = (targetId: string) => bc.onmessage({ data: { senderId: "B", type: "SIGNAL", payload: { targetId } } });
    signal("A");
    expect(onMessageReceived).not.toHaveBeenCalled();
    sockets[0].onclose({ code: 1006 });
    signal("C");
    expect(onMessageReceived).not.toHaveBeenCalled();
    signal("A");
    expect(onMessageReceived).toHaveBeenCalledOnce();
  });
  it("never opens a late-discovered daemon socket after unmount", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    vi.stubGlobal("window", {
      location: new URL("http://localhost:8080"), addEventListener: vi.fn(), removeEventListener: vi.fn(),
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) })));
    connect({ isMeet: true });
    cleanups.splice(0).forEach(f => f());
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(0);
  });
});
