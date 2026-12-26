import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeRoomCode } from "../../../shared/room-code";
import { safeRandomUUID } from "./uuid";
import { deriveRoomKey, encryptText, decryptText } from "./crypto";

afterEach(() => vi.unstubAllGlobals());

describe("room code equivalence", () => {
  it.each([
    ["  abcd-1234 ", "ABCD1234"], ["559-001","559001"], ["000001","000001"],
    ["Acorn-4242","ACORN-4242"], ["ACORN4242","ACORN-4242"], ["ab3d7k9m","AB3D7K9M"],
    ["A123456",""], ["0123456789",""], [" ", ""],
  ])("normalizes %j once", (source, result) => {
    expect(normalizeRoomCode(source)).toBe(result);
    expect(normalizeRoomCode(result)).toBe(result);
  });
});

it("uses the browser random byte source on LAN pages without randomUUID", () => {
  const getRandomValues = vi.fn((bytes:Uint8Array) => bytes.fill(1));
  vi.stubGlobal("crypto",{getRandomValues});
  expect(safeRandomUUID()).toEqual("01010101-0101-4101-8101-010101010101");
  expect(getRandomValues).toHaveBeenCalledOnce();
});

it("round-trips Unicode and multiline timed messages between two browser identities", async () => {
  vi.stubGlobal("window",{crypto:globalThis.crypto});
  const salt = "0123456789abcdef";
  const sender = await deriveRoomKey(" ab3d7k9m ", salt);
  const receiver = await deriveRoomKey("AB3D7K9M", salt);
  for (const text of ["", "שלום 👋🏾\n日本語", "Test ".repeat(512)]) {
    const message = await encryptText(sender,text);
    expect(message.iv).toHaveLength(24);
    expect(await decryptText(receiver,message.ciphertext,message.iv)).toBe(text);
  }
});
