import { describe, expect, it } from "vitest";
import { appendChatMessage, mergeTimedMessages, type UIMessage } from "./ActiveRoom";

const message = (messageId: string, timestamp: number): UIMessage => ({
  messageId, timestamp, senderId: "peer", senderName: "Panda", avatar: "", text: "same text",
});

describe("live, optimistic and replayed messages", () => {
  it("merges a late history window without dropping newer live or pending messages", () => {
    const live = message("live", 53);
    const pending = { ...message("draft", 54), isSending: true };
    const history = Array.from({ length: 50 }, (_, i) => message("history-" + i, i));
    const combined = mergeTimedMessages([live, pending], history);
    expect(combined).toEqual([...history, live, pending]);
    expect(mergeTimedMessages(combined, history)).toEqual(combined);
    expect(mergeTimedMessages(combined, [])).toEqual(combined);
  });

  it("acknowledges optimistic sends from replay and orders by server time", () => {
    const draft = { ...message("m1", 1), isSending: true };
    const late = { ...message("m2", 0), unconfirmed: true };
    const merged = mergeTimedMessages([draft, late], [message("m2", 10), message("m1", 5)]);
    expect(merged.map(m => [m.messageId, m.timestamp, m.isSending, m.unconfirmed]))
      .toEqual([["m1", 5, false, false], ["m2", 10, false, false]]);
  });

  it.each([[0, 1], [1, 0]])("renders Meet chat once across dual delivery order %i, %i", (i, j) => {
    const copies = [message("chat1", 1), { ...message("chat1", 2), senderId: "same peer on LAN" }];
    let messages = appendChatMessage([], copies[i]);
    messages = appendChatMessage(messages, copies[j]);
    messages = appendChatMessage(messages, message("chat2", 2));
    expect(messages.map(m => m.messageId)).toEqual(["chat1", "chat2"]);
  });
});
