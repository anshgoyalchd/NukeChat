import { describe, it, expect } from "vitest";
import { generateIdentity, generateAvatar } from "../../shared/identities";
import { normalizeRoomCode } from "../../shared/room-code";
import { votesRequired } from "./room-policy";

describe("Nuke Chat Logic & Utility Tests", () => {
  describe("Identity Generator", () => {
    it("should generate identity name matching pattern: [Adjective] [Animal] [Number]", () => {
      const identity = generateIdentity();
      expect(identity).toMatch(/^[A-Za-z]+ [A-Za-z]+ \d{3}$/);
    });

    it("should generate deterministic pastel SVG avatars based on name hash", () => {
      const name = "Sleepy Panda 482";
      const avatar1 = generateAvatar(name);
      const avatar2 = generateAvatar(name);
      
      expect(avatar1).toBe(avatar2);
      expect(avatar1).toContain("data:image/svg+xml;utf8");
      expect(avatar1).toContain("%3Csvg");
      expect(avatar1).toContain("%3C%2Fsvg%3E");
    });
  });

  describe("Room Code Generator", () => {
    it("normalizes current, numeric and legacy room codes", () => {
      expect(normalizeRoomCode("abcd-1234")).toBe("ABCD1234");
      expect(normalizeRoomCode("123-456")).toBe("123456");
      expect(normalizeRoomCode("ACORN-4219")).toBe("ACORN-4219");
      expect(normalizeRoomCode("INVALIDCODE")).toBe("");
      expect(normalizeRoomCode("ACORN-99")).toBe("");
    });
  });

  describe("Nuke Voting Threshold Math", () => {
    it("should evaluate threshold correctly for even active count", () => {
      // 4 active, 2 votes = 50% (should NOT nuke)
      expect(2 >= votesRequired(4)).toBe(false);

      // 4 active, 3 votes = 75% (should nuke)
      expect(3 >= votesRequired(4)).toBe(true);

      // 6 active, 3 votes = 50% (should NOT nuke)
      expect(3 >= votesRequired(6)).toBe(false);

      // 6 active, 4 votes = 66% (should nuke)
      expect(4 >= votesRequired(6)).toBe(true);
    });

    it("should evaluate threshold correctly for odd active count", () => {
      // 3 active, 1 vote = 33% (should NOT nuke)
      expect(1 >= votesRequired(3)).toBe(false);

      // 3 active, 2 votes = 66% (should nuke)
      expect(2 >= votesRequired(3)).toBe(true);

      // 7 active, 3 votes = 42% (should NOT nuke)
      expect(3 >= votesRequired(7)).toBe(false);

      // 7 active, 4 votes = 57% (should nuke)
      expect(4 >= votesRequired(7)).toBe(true);
    });

    it("should evaluate threshold correctly for small rooms", () => {
      // 2 active, 1 vote = 50% (should NOT nuke)
      expect(1 >= votesRequired(2)).toBe(false);

      // 2 active, 2 votes = 100% (should nuke)
      expect(2 >= votesRequired(2)).toBe(true);

      // 1 active, 1 vote = 100% (should nuke)
      expect(1 >= votesRequired(1)).toBe(true);
    });
  });
});
