import type { Env } from "./index";

// Admission checks must agree at the HTTP preflight and the socket upgrade.
export function roomCapacity(type: string, env: Partial<Env>): number {
  const [configured, fallback] = type === "p2p" ? [env.MAX_ROOM_CAPACITY_P2P, 12]
    : type === "meet" ? [env.MAX_ROOM_CAPACITY_MEET, 60] : [env.MAX_ROOM_CAPACITY_TIMED, 50];
  const capacity = Number(configured);
  return Number.isSafeInteger(capacity) && capacity > 0 ? capacity : fallback;
}

export function votesRequired(active: number): number {
  return Math.floor(active / 2) + 1;
}
