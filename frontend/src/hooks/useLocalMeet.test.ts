import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalMeet } from "./useLocalMeet";
import { createAnswerQrString, createOfferQrString, parsePairingQr } from "../utils/offlinePairing";

// Single-render harness for this hook's imperative WebRTC and timer paths.
// Avoid DOM, actual device access, network calls and a browser test dependency.
const { effects } = vi.hoisted(() => ({ effects: [] as Array<() => void | (() => void)> }));
vi.mock("react", () => ({
  useRef: (current: unknown) => ({ current }),
  useState: (value: unknown) => [value, vi.fn()],
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void) => effects.push(effect),
}));

const roomCode = "101010";
const expiresAt = "2027-01-01T01:00:00.000Z";
const presenter = { id: "presenter", identity: "Teacher", avatar: "" };
const sdp = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=ice-ufrag:test\r\na=ice-pwd:synthetic\r\na=fingerprint:sha-256 " +
  Array(32).fill("AB").join(":") + "\r\na=candidate:1 1 udp 1 fd00::1234 5678 typ host\r\n";

const connections: FakePeer[] = [];
class FakePeer {
  constructor() { connections.push(this); }
  signalingState = "stable";
  channel = { readyState: "open", send: vi.fn(), close: vi.fn() };
  createDataChannel = () => this.channel;
  getSenders = () => [];
  close = vi.fn();
  createOffer = async () => ({ sdp });
  onicecandidate?: (event: { candidate: null }) => void;
  setLocalDescription = async () => {
    this.signalingState = "have-local-offer";
    this.onicecandidate?.({ candidate: null });
  };
  setRemoteDescription = async () => { this.signalingState = "stable"; };
}
const cleanup: Array<() => void> = [];
const fetchMock = vi.fn();
const restored = vi.fn();
const storage = new Map<string, string>();
function mount(enabled = true) {
  const props = {
    enabled, roomCode, expiresAt, selfPublicId: presenter.id, sessionId: "private",
    hostId: presenter.id, participants: [presenter], sendMessage: vi.fn(),
    onWanRestored: restored, backendUrl: "http://localhost:8787",
  };
  const result = useLocalMeet(props);
  for (const effect of effects) {
    const dispose = effect();
    if (dispose) cleanup.push(dispose);
  }
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("RTCPeerConnection", FakePeer);
  vi.stubGlobal("RTCSessionDescription", class {});
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key),
    removeItem: (key: string) => storage.delete(key),
  });
  fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({ ok: true }) });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose());
  effects.length = connections.length = 0;
  storage.clear();
  restored.mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Meet room lifecycle", () => {
  it("does no media setup or WAN polling for a non-Meet room", async () => {
    mount(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(connections).toHaveLength(0);
  });

  it("excludes the host public identifier during mount and roster refresh", () => {
    const meet = mount();
    meet.handleRoomJoined(presenter.id, presenter.identity, "", [presenter]);
    expect(connections).toHaveLength(0);
  });

  it("stops a late display stream if the room closes during permission selection", async () => {
    const video = { stop: vi.fn(), enabled: true };
    const screen = { getTracks: () => [video], getVideoTracks: () => [video], getAudioTracks: () => [] };
    const getDisplayMedia = vi.fn().mockResolvedValue(screen);
    vi.stubGlobal("navigator", { onLine: true, mediaDevices: { getDisplayMedia } });
    vi.stubGlobal("MediaStream", class {});
    const meet = mount();
    const pending = meet.startScreenShare(false);
    cleanup.splice(0).forEach((dispose) => dispose());
    await pending;
    expect(video.stop).toHaveBeenCalledTimes(1);
    expect(video.enabled).toBe(false);
  });

  it("respects camera and screen permission denial without re-prompting", async () => {
    const denied = new DOMException("cancelled", "NotAllowedError");
    const getDisplayMedia = vi.fn().mockRejectedValue(denied);
    const getUserMedia = vi.fn().mockRejectedValue(denied);
    vi.stubGlobal("navigator", { onLine: true, mediaDevices: { getDisplayMedia, getUserMedia } });
    const meet = mount();
    await meet.startCameraShare("user");
    await meet.startScreenShare();
    expect(getDisplayMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it("publishes an offline room even on an already-online mount and retries before reconnecting", async () => {
    storage.set("nukechat_offline_meet_" + roomCode, "true");
    storage.set("nukechat_host_key_" + roomCode, "fixture");
    let attempts = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/sync")) {
        attempts++;
        return { ok: attempts > 1, json: async () => ({ success: attempts > 1 }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    });
    mount();
    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toBe(1);
    expect(restored).not.toHaveBeenCalled();
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({ roomCode, expiresAt, type: "meet" });
    await vi.advanceTimersByTimeAsync(15000);
    expect(attempts).toBe(2);
    expect(restored).toHaveBeenCalledTimes(1);
    expect(storage.has("nukechat_offline_meet_" + roomCode)).toBe(false);
  });

  it("does not apply another classroom's QR answer or accept a used answer twice", async () => {
    const meet = mount();
    await meet.generateOfflineOfferQr();
    const wrong = await createAnswerQrString("202020", "student", sdp);
    const correct = await createAnswerQrString(roomCode, "student", sdp);
    expect(await meet.applyOfflineAnswerQr(wrong)).toBe(false);
    expect(await meet.applyOfflineAnswerQr(correct)).toBe(true);
    expect(await meet.applyOfflineAnswerQr(correct)).toBe(false);
    meet.broadcastDirectMessage({ type: "CHAT", text: "test" });
    expect(connections[connections.length - 1]?.channel.send).toHaveBeenCalledTimes(1);
  });
});

describe("offline pairing", () => {
  it("round trips a valid IPv6 host candidate and port", async () => {
    const parsed = await parsePairingQr(await createOfferQrString(roomCode, "teacher", sdp));
    expect(parsed?.sdp).toContain("fd00::1234 5678 typ host");
  });

  it("rejects unknown QR message types", async () => {
    const raw = await createOfferQrString(roomCode, "teacher", sdp);
    expect(await parsePairingQr(raw.replace("NC2:O", "NC2:X"))).toBeNull();
  });
});
