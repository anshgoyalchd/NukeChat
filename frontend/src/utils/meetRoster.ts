interface Attendee {
  id: string;
  identity: string;
  avatar: string;
}

type RaiseMessage = { senderId: string; senderName: string; timestamp: number; text?: string };

export function getHandRaises(messages: RaiseMessage[], attendees: Attendee[], now: number) {
  const present = new Set(attendees.map(peer => peer.id));
  const activeHandRaises = new Set<string>();
  let recentHandRaise: RaiseMessage | undefined;
  let nextUpdate = Infinity;
  for (const message of messages) {
    if (!present.has(message.senderId) || message.text !== `✋ ${message.senderName} raised their hand!`) continue;
    const age = now - message.timestamp;
    if (age >= 60000) continue;
    activeHandRaises.add(message.senderId);
    if (age < 10000) {
      recentHandRaise = message;
      nextUpdate = Math.min(nextUpdate, message.timestamp + 10000);
    }
    nextUpdate = Math.min(nextUpdate, message.timestamp + 60000);
  }
  return { activeHandRaises, recentHandRaise, nextUpdate };
}

/** One row per public participant ID. Names need not be unique on a LAN. */
export function getMeetRoster(
  participants: Attendee[],
  lanParticipants: Attendee[],
  self: Attendee,
  hostId: string
) {
  const peers = new Map<string, Attendee>();
  // Prefer server-assigned names for peers seen by both transports.
  for (const peer of [...lanParticipants, ...participants]) {
    if (peer.id) peers.set(peer.id, peer);
  }
  if (!peers.has(self.id)) peers.set(self.id, self);
  return {
    hostParticipant: peers.get(hostId),
    joinees: [...peers.values()].filter((p) => p.id !== hostId),
    total: peers.size,
  };
}
