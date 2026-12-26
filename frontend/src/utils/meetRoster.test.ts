import { expect, it } from "vitest";
import { getMeetRoster, getHandRaises } from "./meetRoster";

const host = { id: "host", identity: "Guest", avatar: "host.svg" };
const cloud = { id: "cloud", identity: "Guest #2", avatar: "cloud.svg" };
const local = { id: "local", identity: "Guest", avatar: "" };
const duplicate = { ...cloud, identity: "Guest" };

it("expires single and repeated hand raises without counting chat or departed attendees", () => {
  const raised = { senderId:local.id, senderName:"Guest", text:"✋ Guest raised their hand!", timestamp:1000 };
  const messages = [raised, {...raised,timestamp:2000}, {...raised,senderId:cloud.id}, {...raised,text:"✋ Hello"}];
  const initial = getHandRaises(messages,[local],3000);
  expect([...initial.activeHandRaises]).toEqual([local.id]);
  expect(initial.recentHandRaise?.timestamp).toBe(2000);
  expect(initial.nextUpdate).toBe(11000);
  expect(getHandRaises(messages,[local],12000).recentHandRaise).toBeUndefined();
  expect(getHandRaises(messages,[local],61999).activeHandRaises.size).toBe(1);
  expect(getHandRaises(messages,[local],62000).activeHandRaises.size).toBe(0);
  expect(getHandRaises(messages,[],3000).recentHandRaise).toBeUndefined();
});

it("merges overlapping cloud and LAN rosters by ID even for duplicate names", () => {
  for (const self of [host, cloud, local]) {
    const result = getMeetRoster([host, cloud], [duplicate, local], self, host.id);
    expect(result.joinees.map((p) => p.id).sort()).toEqual(["cloud", "local"]);
    expect(result.joinees.find((p) => p.id === cloud.id)).toEqual(cloud);
    expect(result.hostParticipant).toEqual(host);
    expect(result.total).toBe(3);
  }
});

it("counts self exactly once before discovery and removes departed attendees", () => {
  expect(getMeetRoster([], [], host, host.id)).toMatchObject({ total: 1, joinees: [] });
  expect(getMeetRoster([host], [], local, host.id)).toMatchObject({ total: 2, joinees: [local] });
  expect(getMeetRoster([host], [], host, host.id)).toMatchObject({ total: 1, joinees: [] });
});
