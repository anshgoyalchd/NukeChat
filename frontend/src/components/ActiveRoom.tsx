import React, { useState, useEffect, useCallback, useRef } from "react";
import { useWebSocket } from "../hooks/useWebSocket";
import { MAX_FILE_SIZE_BYTES, useWebRTC, type OfferedFile } from "../hooks/useWebRTC";
import { useLocalMeet } from "../hooks/useLocalMeet";
import { deriveRoomKey, encryptText, decryptText } from "../utils/crypto";
import { DEFAULT_ICE_SERVERS } from "../utils/ice";
import { safeRandomUUID } from "../utils/uuid";
import { TimedChat } from "./TimedChat";
import { P2PChat } from "./P2PChat";
import { LocalMeet } from "./LocalMeet";
import { WsEnvelope, WsEventType, Participant, RoomType } from "../../../shared/types";

export interface UIMessage {
  messageId: string;
  senderId: string;
  senderName: string;
  avatar: string;
  text?: string;
  file?: {
    fileId: string;
    name: string;
    size: number;
    mimeType: string;
    blobUrl: string;
    checksumVerified?: boolean;
  };
  timestamp: number;
  isSending?: boolean;
  unconfirmed?: boolean;
}

// History decryption can finish after live traffic. Preserve newer local entries and
// resolve optimistic sends when the same message appears in either server feed.
export function mergeTimedMessages(current: UIMessage[], incoming: UIMessage[]): UIMessage[] {
  const byId = new Map(current.map(message => [message.messageId, message]));
  for (const message of incoming) {
    const known = byId.get(message.messageId);
    if (!known) byId.set(message.messageId, message);
    else if (known.isSending || known.unconfirmed) {
      byId.set(message.messageId, { ...known, timestamp: message.timestamp, isSending: false, unconfirmed: false });
    }
  }
  return [...byId.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export function appendChatMessage(current: UIMessage[], incoming: UIMessage) {
  return current.some(message => message.messageId === incoming.messageId)
    ? current : [...current, incoming];
}

interface ActiveRoomProps {
  roomCode: string;
  roomType: RoomType;
  sessionId: string;
  identityName: string;
  avatarUrl: string;
  salt: string;
  expiresAt: string;
  hostId?: string;
  onGoHome: () => void;
  onRoomNuked: () => void;
  onRoomExpired: () => void;
  backendUrl: string;
}

export const ActiveRoom: React.FC<ActiveRoomProps> = ({
  roomCode,
  roomType,
  sessionId,
  identityName,
  avatarUrl,
  salt,
  expiresAt,
  hostId,
  onGoHome,
  onRoomNuked,
  onRoomExpired,
  backendUrl,
}) => {
  const isCreator =
    (typeof sessionStorage !== "undefined" &&
      sessionStorage.getItem(`nukechat_is_creator_${roomCode}`) === "true") ||
    false;
  const storedHostKey = isCreator
    ? (typeof localStorage !== "undefined" && localStorage.getItem(`nukechat_host_key_${roomCode}`)) || ""
    : "";
  const [currentHostId, setCurrentHostId] = useState<string>(isCreator ? sessionId : (hostId || ""));
  const [roomKey, setRoomKey] = useState<CryptoKey | null>(null);
  const [keyUnavailable, setKeyUnavailable] = useState(false);
  const roomKeyRef = useRef<CryptoKey | null>(null);
  const [messages, setMessages] = useState<UIMessage[]>([]);
  const [participants, setParticipants] = useState<Participant[]>(() => [
    {
      id: sessionId,
      identity: identityName,
      avatar: avatarUrl,
      joinedAt: Date.now(),
      isActive: true,
    },
  ]);
  const [nukeVotesState, setNukeVotesState] = useState({ votesCount: 0, neededVotes: 0 });
  const [iceServers, setIceServers] = useState<RTCIceServer[]>(() =>
    /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(backendUrl) ? [] : DEFAULT_ICE_SERVERS
  );
  const [myIdentityName, setMyIdentityName] = useState<string>(identityName);

  // BUG-004: ref to hold selfPublicId before useWebSocket hook runs (avoids stale closure)
  const selfPublicIdRef = useRef<string | null>(null);
  const rosterRef = useRef(participants);
  const objectURLs = useRef(new Map<string, string>());
  useEffect(() => () => {
    objectURLs.current.forEach((_sender, url) => URL.revokeObjectURL(url));
    objectURLs.current.clear();
  }, []);

  // Synchronize local identity when prop changes
  useEffect(() => {
    setMyIdentityName(identityName);
  }, [identityName]);

  // Fetch TURN server credentials for P2P/Meet mode on mount
  useEffect(() => {
    if (roomType === "p2p" || roomType === "meet") {
      fetch(`${backendUrl}/api/ice-servers`)
        .then((res) => res.json())
        .then((data) => {
          if (data.success && data.iceServers) {
            console.log("[P2P/Meet] Fetched custom TURN/STUN ICE servers.");
            setIceServers(data.iceServers);
          }
        })
        .catch((err) => {
          console.error("[P2P/Meet] Failed to fetch TURN credentials, falling back to STUN:", err);
        });
    }
  }, [roomType, backendUrl]);

  // Helper to reliably retrieve or derive the E2EE key on demand
  const getOrDeriveRoomKey = useCallback(async (): Promise<CryptoKey | null> => {
    if (roomKeyRef.current) return roomKeyRef.current;
    if (roomType !== "timed") return null;
    try {
      const key = await deriveRoomKey(roomCode, salt);
      roomKeyRef.current = key;
      setKeyUnavailable(false);
      setRoomKey(key);
      return key;
    } catch (e) {
      setKeyUnavailable(true);
      console.error("[E2EE] Failed to derive room key:", e);
      return null;
    }
  }, [roomCode, salt, roomType]);

  // Derive E2EE Key from room credentials on load
  useEffect(() => {
    if (roomType === "timed") {
      getOrDeriveRoomKey();
    }
  }, [roomType, getOrDeriveRoomKey]);

  // WebSocket event handler
  const handleWebSocketMessage = async (envelope: WsEnvelope) => {
    switch (envelope.type) {
      case WsEventType.ROOM_JOINED: {
        const payload = envelope.payload;
        if (payload.selfPublicId) selfPublicIdRef.current = payload.selfPublicId;
        rosterRef.current = payload.participants;
        setParticipants(payload.participants);
        setCurrentHostId(payload.hostId || "");
        // If this client joined, adopt server-confirmed (possibly deduplicated) identity
        if ((envelope.senderId === (selfPublicIdRef.current || sessionId)) && payload.identity) {
          setMyIdentityName(payload.identity);
        }

        // Notify peer managers
        if (roomType === "p2p") {
          webRTC.handleRoomJoined(
            envelope.senderId,
            payload.identity,
            payload.avatar,
            payload.participants,
            payload.selfPublicId,
            payload.reconnectingIds
          );
        } else if (roomType === "meet") {
          localMeet.handleRoomJoined(
            envelope.senderId,
            payload.identity,
            payload.avatar,
            payload.participants,
            payload.selfPublicId
          );
        }
        break;
      }

      case WsEventType.PEER_LEFT: {
        const payload = envelope.payload;
        const departedId = payload?.participantId || envelope.senderId;

        rosterRef.current = payload?.participants ?? rosterRef.current.filter(p => p.id !== departedId);
        setParticipants(rosterRef.current);

        // Notify WebRTC peer manager of peer left
        if (roomType === "p2p") {
          webRTC.handlePeerLeft(departedId);
        } else if (roomType === "meet") {
          localMeet.handlePeerLeft(departedId);
        }
        break;
      }

      case "HOST_CHANGED": {
        setCurrentHostId(envelope.payload?.hostId || "");
        break;
      }

      case "PEER_ANNOUNCE" as any: {
        const studentId = envelope.senderId;
        const studentName = envelope.payload?.identity || "Student";
        const studentAvatar = envelope.payload?.avatar || "";

        const self = selfPublicIdRef.current || sessionId;
        if (roomType === "meet" && currentHostId === self) {
          const updated = [...rosterRef.current];
          if (!updated.some(p => p.id === studentId)) {
            updated.push({ id: studentId, identity: studentName, avatar: studentAvatar, joinedAt: Date.now(), isActive: true });
          }
          if (!updated.some(p => p.id === self)) {
            updated.unshift({ id: self, identity: myIdentityName, avatar: avatarUrl, joinedAt: Date.now(), isActive: true });
          }
          // Send once outside the state updater, which React may invoke twice.
          sendMessage(WsEventType.ROOM_JOINED, { participants: updated, hostId: self, identity: myIdentityName });
          localMeet.handleRoomJoined(studentId, studentName, studentAvatar, updated);
          rosterRef.current = updated;
          setParticipants(updated);
        }
        break;
      }

      case WsEventType.MESSAGE_BROADCAST: {
        const payload = envelope.payload;

        if (roomType === "meet") {
          // Classroom Q&A message — skip our own echoes
          if (envelope.senderId === (selfPublicIdRef.current || sessionId)) return;
          const sender = rosterRef.current.find((p) => p.id === envelope.senderId);
          const id = payload.messageId || safeRandomUUID();
          setMessages((prev) => appendChatMessage(prev, {
            messageId: id,
            senderId: envelope.senderId,
            senderName: payload.senderName || sender?.identity || "Student",
            avatar: sender ? sender.avatar : "",
            text: payload.text,
            timestamp: envelope.timestamp || Date.now(),
          }));
          return;
        }

        const currentKey = await getOrDeriveRoomKey();
        if (!currentKey) return;

        // Decrypt ciphertext on the fly
        try {
          const decryptedText = await decryptText(currentKey, payload.ciphertext, payload.nonce);
          
          // Map participant ID to their identity name & avatar
          const sender = rosterRef.current.find((p) => p.id === envelope.senderId);
          const senderName = sender ? sender.identity : "Unknown Panda";
          const senderAvatar = sender ? sender.avatar : "";

          setMessages((prev) => mergeTimedMessages(prev, [{
            messageId: payload.messageId,
            senderId: envelope.senderId,
            senderName,
            avatar: senderAvatar,
            text: decryptedText,
            timestamp: envelope.timestamp,
          }]));
        } catch (err) {
          console.error("[E2EE] Decryption failed for message:", envelope, err);
        }
        break;
      }

      case WsEventType.NUKE_VOTE_CAST: {
        setNukeVotesState({
          votesCount: envelope.payload.votesCount,
          neededVotes: envelope.payload.neededVotes,
        });
        break;
      }

      case WsEventType.SIGNAL: {
        if (roomType === "p2p") {
          webRTC.handleSignal(envelope.senderId, envelope.payload.signal);
        } else if (roomType === "meet") {
          localMeet.handleSignal(envelope.senderId, envelope.payload.signal);
        }
        break;
      }

      case "HISTORY": {
        // Decrypt historical messages when joining a Timed Chat
        const currentKey = await getOrDeriveRoomKey();
        if (!currentKey) return;
        const payload = envelope.payload || [];
        const histMsgs: UIMessage[] = [];

        for (const item of payload) {
          try {
            const dec = await decryptText(currentKey, item.ciphertext, item.nonce);
            const sender = rosterRef.current.find(p => p.id === item.senderId);
            histMsgs.push({
              messageId: item.messageId,
              senderId: item.senderId,
              senderName: sender?.identity || "Past Member",
              avatar: sender?.avatar || `data:image/svg+xml;utf8,${encodeURIComponent('<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><rect width="100" height="100" fill="#E4E2DD"/><circle cx="50" cy="50" r="20" fill="#6B6B73"/></svg>')}`,
              text: dec,
              timestamp: item.timestamp,
            });
          } catch (e) {
            console.error("[E2EE] History decryption failed for item:", item, e);
          }
        }
        setMessages(prev => mergeTimedMessages(prev, histMsgs));
        break;
      }
    }
  };

  // WebSocket Hook
  const { isConnected, isLocalDaemon, sendMessage, reconnect, selfPublicId, connectionError } = useWebSocket({
    roomCode,
    sessionId,
    identityName,
    avatarUrl,
    onMessageReceived: handleWebSocketMessage,
    onRoomNuked,
    onRoomExpired,
    backendUrl,
    isMeet: roomType === "meet",
    hostKey: storedHostKey,
  });
  const myId = selfPublicId || sessionId;

  useEffect(() => {
    if (isConnected) return;
    const delay = Date.parse(expiresAt) - Date.now();
    if (!Number.isFinite(delay)) return;
    const timeout = setTimeout(onRoomExpired, Math.max(0, delay));
    return () => clearTimeout(timeout);
  }, [expiresAt, isConnected, roomType, onRoomExpired]);

  // WebRTC P2P Callbacks
  const handleP2PTextReceived = useCallback((msg: { messageId: string; senderId: string; senderName: string; avatar?: string; text: string; timestamp: number }) => {
    setMessages((prev) => {
      if (prev.some((m) => m.messageId === msg.messageId)) return prev;
      const sender = participants.find((p) => p.id === msg.senderId);
      return [
        ...prev,
        {
          messageId: msg.messageId,
          senderId: msg.senderId,
          senderName: msg.senderName || sender?.identity || "Peer",
          avatar: msg.avatar || sender?.avatar || "",
          text: msg.text,
          timestamp: msg.timestamp,
        },
      ];
    });
  }, [participants]);

  const handleP2PFileReceived = useCallback((file: OfferedFile & { blobUrl: string; checksumVerified: boolean }) => {
    objectURLs.current.set(file.blobUrl, file.senderId);
    setMessages((prev) => {
      const idx = prev.findIndex((m) => m.file?.fileId === file.fileId);
      if (idx !== -1) {
        const updated = [...prev];
        updated[idx] = {
          ...updated[idx],
          file: {
            ...updated[idx].file!,
            blobUrl: file.blobUrl,
            checksumVerified: file.checksumVerified,
          },
        };
        return updated;
      }

      // Find sender avatar
      const sender = participants.find((p) => p.id === file.senderId);
      return [
        ...prev,
        {
          messageId: file.fileId,
          senderId: file.senderId,
          senderName: file.senderName,
          avatar: sender ? sender.avatar : "",
          file: {
            fileId: file.fileId,
            name: file.name,
            size: file.size,
            mimeType: file.mimeType,
            blobUrl: file.blobUrl,
            checksumVerified: file.checksumVerified,
          },
          timestamp: Date.now(),
        },
      ];
    });
  }, [participants]);

  const handleP2PFileOffered = useCallback((offered: { fileId: string; name: string; size: number; mimeType: string; senderId: string; senderName: string; timestamp: number }) => {
    setMessages((prev) => {
      // Don't add duplicate card if already present
      if (prev.some((m) => m.file?.fileId === offered.fileId)) {
        return prev;
      }

      const sender = participants.find((p) => p.id === offered.senderId || p.identity === offered.senderName);
      return [
        ...prev,
        {
          messageId: offered.fileId,
          senderId: offered.senderId,
          senderName: offered.senderName,
          avatar: sender ? sender.avatar : "",
          file: {
            fileId: offered.fileId,
            name: offered.name,
            size: offered.size,
            mimeType: offered.mimeType,
            blobUrl: "", // Awaiting P2P download
          },
          timestamp: offered.timestamp,
        },
      ];
    });
  }, [participants]);

  const handlePeerDisconnected = useCallback((departedId: string) => {
    objectURLs.current.forEach((sender, url) => {
      if (sender === departedId) {
        URL.revokeObjectURL(url);
        objectURLs.current.delete(url);
      }
    });
    setMessages((prev) => prev.filter((m) => m.senderId !== departedId));
    setParticipants((prev) => prev.filter((p) => p.id !== departedId));
  }, []);

  // WebRTC Hook
  const webRTC = useWebRTC({
    sessionId,
    selfPublicId: selfPublicId || undefined,
    roomCode,
    sendMessage,
    onTextReceived: handleP2PTextReceived,
    onFileOffered: handleP2PFileOffered,
    onFileReceived: handleP2PFileReceived,
    onPeerDisconnected: handlePeerDisconnected,
    iceServers,
  });

  // Direct LAN message handler (works when broadcaster or student has no internet)
  const handleDirectLANMessage = useCallback((msg: any) => {
    if (msg.type === "CHAT") {
      setMessages((prev) => appendChatMessage(prev, {
        messageId: msg.messageId,
        senderId: msg.senderId,
        senderName: msg.senderName,
        avatar: msg.avatar,
        text: msg.text,
        timestamp: msg.timestamp || Date.now(),
      }));
    } else if (msg.type === "HAND_RAISE") {
      setMessages((prev) => [
        ...prev,
        {
          messageId: msg.messageId || safeRandomUUID(),
          senderId: msg.senderId,
          senderName: msg.senderName,
          avatar: "",
          text: `✋ ${msg.senderName} raised their hand!`,
          timestamp: Date.now(),
        },
      ]);
    }
  }, []);

  // LocalMeet Hook
  const localMeet = useLocalMeet({
    enabled: roomType === "meet",
    expiresAt,
    roomCode,
    sessionId,
    selfPublicId: selfPublicId || undefined,
    hostId: currentHostId,
    sendMessage,
    iceServers,
    participants,
    identityName: myIdentityName,
    avatarUrl,
    onDirectChatMessage: handleDirectLANMessage,
    isConnected,
    isLocalDaemon,
    backendUrl,
    onWanRestored: reconnect,
  });

  const pendingAcks = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    for (const message of messages) {
      if (!message.isSending && pendingAcks.current.has(message.messageId)) {
        clearTimeout(pendingAcks.current.get(message.messageId));
        pendingAcks.current.delete(message.messageId);
      }
    }
  }, [messages]);
  useEffect(() => () => {
    pendingAcks.current.forEach(timeout => clearTimeout(timeout));
    pendingAcks.current.clear();
  }, []);

  // Send Message coordinator
  const handleSendMessage = async (text: string) => {
    if (roomType === "timed") {
      if (!roomKey || !isConnected) return;
      
      const messageId = safeRandomUUID();
      
      // Render locally with optimistic buffer
      setMessages((prev) => [
        ...prev,
        {
          messageId,
          senderId: myId,
          senderName: myIdentityName,
          avatar: avatarUrl,
          text,
          timestamp: Date.now(),
          isSending: true,
        },
      ]);

      const markUnconfirmed = () => setMessages(prev => prev.map(message =>
        message.messageId === messageId && message.isSending
          ? { ...message, isSending: false, unconfirmed: true } : message));
      pendingAcks.current.set(messageId, setTimeout(markUnconfirmed, 15_000));
      try {
        const encrypted = await encryptText(roomKey, text);
        const sent = sendMessage(WsEventType.MESSAGE_SENT, {
          messageId,
          nonce: encrypted.iv,
          ciphertext: encrypted.ciphertext,
        });
        if (!sent) markUnconfirmed();
      } catch (err) {
        markUnconfirmed();
        console.error("[E2EE] Message encryption failed:", err);
      }
    } else if (roomType === "meet") {
      const messageId = safeRandomUUID();
      // Render locally with optimistic buffer
      setMessages((prev) => [
        ...prev,
        {
          messageId,
          senderId: myId,
          senderName: myIdentityName,
          avatar: avatarUrl,
          text,
          timestamp: Date.now(),
        },
      ]);

      const chatPayload = {
        type: "CHAT",
        messageId,
        senderId: localMeet.advertisedId,
        senderName: myIdentityName,
        avatar: avatarUrl,
        text,
        timestamp: Date.now(),
      };

      // 1. Broadcast over direct WebRTC LAN DataChannels (100% offline local Wi-Fi)
      localMeet.broadcastDirectMessage(chatPayload);

      // 2. Broadcast over WebSocket & BroadcastChannel
      sendMessage(WsEventType.MESSAGE_SENT, {
        messageId,
        text,
        senderName: myIdentityName,
      });
    } else {
      // P2P Text Send
      const msgId = webRTC.sendP2PText(text, myIdentityName, avatarUrl);
      setMessages((prev) => [
        ...prev,
        {
          messageId: msgId,
          senderId: myId,
          senderName: myIdentityName,
          avatar: avatarUrl,
          text,
          timestamp: Date.now(),
        },
      ]);
    }
  };

  const handleSendFile = async (file: File) => {
    if (roomType !== "p2p") return;

    // BUG-010 fix: reject files over 100 MB to prevent memory exhaustion in peer browsers
    if (file.size > MAX_FILE_SIZE_BYTES) {
      alert(`File is too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Maximum file size is 100 MB.`);
      return;
    }
    
    // Trigger P2P file sender (registers in persistent host registry & broadcasts offer)
    const sent = await webRTC.sendP2PFile(file);
    if (!sent) return;
    const blobUrl = URL.createObjectURL(file);
    objectURLs.current.set(blobUrl, myId);

    // Render local file bubble optimistically
    setMessages((prev) => [
      ...prev,
      {
        messageId: sent.fileId,
        senderId: myId,
        senderName: myIdentityName,
        avatar: avatarUrl,
        file: {
          fileId: sent.fileId,
          name: sent.name,
          size: sent.size,
          mimeType: sent.mimeType,
          blobUrl,
        },
        timestamp: sent.timestamp,
      },
    ]);
  };

  const handleDownloadFile = (fileId: string, senderId: string) => {
    if (!webRTC.requestP2PFile(fileId, senderId)) {
      alert("The sender is not connected. Retry when the direct connection is ready.");
    }
  };

  const handleNukeClick = () => {
    sendMessage(WsEventType.NUKE_VOTE_CAST, {});
  };

  if (!roomKey && roomType === "timed") {
    return (
      <div className="flex-grow flex items-center justify-center">
        {keyUnavailable ? (
          <div className="text-center p-4">
            <p role="alert">Unable to start encryption. Use HTTPS and a browser with Web Crypto support.</p>
            <button onClick={onGoHome} className="mt-4 rounded-xl bg-indigo-600 px-4 py-3 text-white">
              Leave Room
            </button>
          </div>
        ) : (
          <div className="text-secondaryText font-mono text-xs uppercase tracking-widest animate-pulse">
            Preparing encryption…
          </div>
        )}
      </div>
    );
  }

  if (roomType === "timed") {
    return (
      <TimedChat
        roomCode={roomCode}
        participants={participants}
        mySessionId={myId}
        connectionError={connectionError}
        messages={messages}
        onSendMessage={handleSendMessage}
        onNukeClick={handleNukeClick}
        onLeaveClick={onGoHome}
        nukeVotesState={nukeVotesState}
        expiresAt={expiresAt}
        isConnected={isConnected}
      />
    );
  }

  if (roomType === "meet") {
    return (
      <LocalMeet
        roomCode={roomCode}
        participants={participants}
        lanParticipants={localMeet.lanParticipants}
        mySessionId={myId}
        hostId={currentHostId || localMeet.pairedHostId}
        identityName={myIdentityName}
        messages={messages}
        onSendMessage={handleSendMessage}
        onNukeClick={handleNukeClick}
        onLeaveClick={onGoHome}
        nukeVotesState={nukeVotesState}
        isConnected={isConnected}
        isHost={localMeet.isHost}
        isScreenSharing={localMeet.isScreenSharing}
        isMicActive={localMeet.isMicActive}
        isHostPresenting={localMeet.isHostPresenting}
        broadcastSource={localMeet.broadcastSource}
        cameraFacingMode={localMeet.cameraFacingMode}
        broadcastError={localMeet.broadcastError}
        streamHealth={localMeet.streamHealth}
        localStream={localMeet.localStream}
        remoteStream={localMeet.remoteStream}
        qualityMode={localMeet.qualityMode}
        setQualityMode={localMeet.setQualityMode}
        activeViewersCount={localMeet.activeViewersCount}
        starViewersCount={localMeet.starViewersCount}
        relayViewersCount={localMeet.relayViewersCount}
        peerTopologyMap={localMeet.peerTopologyMap}
        connectionTopology={localMeet.connectionTopology}
        startScreenShare={localMeet.startScreenShare}
        startCameraShare={localMeet.startCameraShare}
        switchCameraFacingMode={localMeet.switchCameraFacingMode}
        cycleCameraLens={localMeet.cycleCameraLens}
        stopBroadcast={localMeet.stopBroadcast}
        toggleMic={localMeet.toggleMic}
        retryStudentConnection={localMeet.retryStudentConnection}
        internetState={localMeet.internetState}
        isLocalDaemon={isLocalDaemon}
        generateOfflineOfferQr={localMeet.generateOfflineOfferQr}
        applyOfflineOfferAndGenerateAnswerQr={localMeet.applyOfflineOfferAndGenerateAnswerQr}
        applyOfflineAnswerQr={localMeet.applyOfflineAnswerQr}
      />
    );
  }

  return (
    <P2PChat
      roomCode={roomCode}
      participants={participants}
      mySessionId={myId}
      connectionError={connectionError}
      messages={messages}
      onSendMessage={handleSendMessage}
      onSendFile={handleSendFile}
      onDownloadFile={handleDownloadFile}
      onNukeClick={handleNukeClick}
      onLeaveClick={onGoHome}
      onReconnect={webRTC.reconnectAll}
      nukeVotesState={nukeVotesState}
      activePeers={webRTC.activePeers}
      fileProgress={webRTC.fileProgress}
      fileError={webRTC.fileError}
      isConnected={isConnected}
    />
  );
};
