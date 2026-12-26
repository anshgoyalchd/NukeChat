import { useEffect, useRef, useState } from "react";
import { FileOfferPayload } from "../../../shared/types";
import { storeFileMetadata, storeChunk, getFileChunks, deleteSenderFiles } from "../utils/db";
import { DEFAULT_ICE_SERVERS } from "../utils/ice";
import { safeRandomUUID } from "../utils/uuid";
import { bufToHex } from "../utils/crypto";

async function fileChecksum(blob: Blob) {
  return bufToHex(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
}

export interface OfferedFile {
  fileId: string;
  name: string;
  size: number;
  mimeType: string;
  senderId: string;
  senderName: string;
  timestamp: number;
}

export interface P2PTextMessage {
  messageId: string;
  senderId: string;
  senderName: string;
  avatar?: string;
  text: string;
  timestamp: number;
}

interface UseWebRTCProps {
  sessionId: string;
  selfPublicId?: string;
  roomCode: string;
  sendMessage: (type: string, payload: any) => void;
  onTextReceived: (msg: P2PTextMessage) => void;
  onFileOffered: (file: OfferedFile) => void;
  onFileReceived: (file: OfferedFile & { blobUrl: string; checksumVerified: boolean }) => void;
  onPeerDisconnected?: (peerId: string) => void;
  iceServers?: RTCIceServer[];
}

interface PeerConnectionItem {
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  identity: string;
  avatar: string;
  connectionState: RTCIceConnectionState;
}

interface HostedFileItem {
  fileId: string;
  file: File;
  name: string;
  size: number;
  mimeType: string;
  totalChunks: number;
  hash: string;
  timestamp: number;
}

const CHUNK_SIZE = 32768;
export const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024;

// A 100 MiB transfer has 3,200 chunks. Rendering every chunk also scrolls the
// conversation, so only update when the visible percentage changes.
function progressChanged(done: number, total: number) {
  return done === 1 || done === total ||
    Math.round(done * 100 / total) !== Math.round((done - 1) * 100 / total);
}

function waitForDrain(channel: RTCDataChannel, resume: () => void) {
  // A channel can close instead of draining. Let the caller's ready-state
  // guard stop the transfer and release any outstanding progress indicator.
  const wake = () => {
    channel.removeEventListener("bufferedamountlow", wake);
    channel.removeEventListener("close", wake);
    resume();
  };
  channel.addEventListener("bufferedamountlow", wake, { once: true });
  channel.addEventListener("close", wake, { once: true });
}

// A history or catalog can outgrow the SCTP message limit even though each
// original item fit. Keep the existing array envelope and preserve its order.
function* replayFrames(type: "CHAT_HISTORY" | "FILE_CATALOG", items: object[], limit: number) {
  const encoder = new TextEncoder();
  const prefix = `{"type":"${type}","payload":[`;
  const overhead = prefix.length + 2;
  let batch: string[] = [];
  let size = overhead;
  for (const item of items) {
    const encoded = JSON.stringify(item);
    const bytes = encoder.encode(encoded).byteLength;
    if (bytes + overhead > limit) {
      console.warn("[P2P] Skipped a replay item larger than the channel limit.");
      continue;
    }
    if (size + bytes + (batch.length ? 1 : 0) > limit) {
      yield prefix + batch.join(",") + "]}";
      batch = [];
      size = overhead;
    }
    size += bytes + (batch.length ? 1 : 0);
    batch.push(encoded);
  }
  if (batch.length) yield prefix + batch.join(",") + "]}";
}

function sendBatches(dc: RTCDataChannel, type: "CHAT_HISTORY" | "FILE_CATALOG", items: object[], limit: number) {
  // Snapshot the references once. Live messages arriving during a pause are
  // sent separately and must not become part of this replay.
  const frames = replayFrames(type, items.slice(), limit);
  dc.bufferedAmountLowThreshold = 128 * 1024;
  const pump = () => {
    try {
      while (dc.readyState === "open") {
        if (dc.bufferedAmount > 256 * 1024) {
          waitForDrain(dc, pump);
          return;
        }
        const frame = frames.next();
        if (frame.done) return;
        dc.send(frame.value);
      }
    } catch (error) {
      console.error("[P2P] Replay interrupted:", error);
    }
  };
  pump();
}

interface ReceivingFile extends FileOfferPayload {
  senderName: string;
  senderId: string;
  pending: Set<number>;
  received: Set<number>;
  requested: boolean;
}

export const useWebRTC = ({
  sessionId,
  selfPublicId,
  roomCode,
  sendMessage,
  onTextReceived,
  onFileOffered,
  onFileReceived,
  onPeerDisconnected,
  iceServers = DEFAULT_ICE_SERVERS,
}: UseWebRTCProps) => {
  const [activePeers, setActivePeers] = useState<Record<string, { identity: string; avatar: string; state: string }>>({});
  const [fileProgress, setFileProgress] = useState<Record<string, { name: string; progress: number; total: number; isSending: boolean }>>({});
  const [fileError, setFileError] = useState("");

  // BUG-004: use selfPublicId as local peer identity when available; fall back to sessionId
  const selfPublicIdRef = useRef<string | null>(selfPublicId || null);
  useEffect(() => {
    if (selfPublicId) selfPublicIdRef.current = selfPublicId;
  }, [selfPublicId]);
  const myPeerId = () => selfPublicIdRef.current || sessionId;

  const peersRef = useRef<Record<string, PeerConnectionItem>>({});
  const iceServersRef = useRef<RTCIceServer[]>(iceServers);
  useEffect(() => {
    iceServersRef.current = iceServers;
  }, [iceServers]);

  // Candidate queues for P2P connections
  const peerCandidatesQueueRef = useRef<Record<string, RTCIceCandidateInit[]>>({});
  const reconnectThrottleRef = useRef<Record<string, number>>({});
  
  // Persistent registry of files hosted by THIS user (lives until user leaves the room)
  const myHostedFilesRef = useRef<Record<string, HostedFileItem>>({});

  // In-memory buffer of all active text messages in the room (synced to new joiners)
  const chatHistoryRef = useRef<P2PTextMessage[]>([]);

  // Metadata of files being received from other peers
  const receivingFilesRef = useRef<Record<string, ReceivingFile>>(Object.create(null));
  const downloaded = useRef(new Map<string, string>());

  // Sync callbacks to refs to prevent stale closure scope bugs
  const onTextReceivedRef = useRef(onTextReceived);
  const onFileOfferedRef = useRef(onFileOffered);
  const onFileReceivedRef = useRef(onFileReceived);
  const onPeerDisconnectedRef = useRef(onPeerDisconnected);

  useEffect(() => {
    onTextReceivedRef.current = onTextReceived;
    onFileOfferedRef.current = onFileOffered;
    onFileReceivedRef.current = onFileReceived;
    onPeerDisconnectedRef.current = onPeerDisconnected;
  }, [onTextReceived, onFileOffered, onFileReceived, onPeerDisconnected]);

  // Helper: get list of active peers for UI
  const updatePeersState = () => {
    const list: Record<string, { identity: string; avatar: string; state: string }> = {};
    Object.keys(peersRef.current).forEach((id) => {
      const item = peersRef.current[id];
      list[id] = {
        identity: item.identity,
        avatar: item.avatar,
        state: item.dc?.readyState === "open" ? "connected" : item.dc?.readyState || "new",
      };
    });
    setActivePeers(list);
  };

  const clearProgress = (fileId: string) => {
    setFileProgress(prev => {
      if (!prev[fileId]) return prev;
      const next = { ...prev };
      delete next[fileId];
      return next;
    });
  };

  const interruptDownloads = (peerId: string) => {
    for (const file of Object.values(receivingFilesRef.current)) {
      if (file.senderId !== peerId || !file.requested) continue;
      // Replace the record to invalidate any pending writes from this connection.
      receivingFilesRef.current[file.fileId] = { ...file, pending: new Set(), received: new Set(), requested: false };
      clearProgress(file.fileId);
    }
  };

  // 1. Reset peer socket connection without touching messages or files
  const resetPeerConnection = (peerId: string) => {
    const item = peersRef.current[peerId];
    if (item) {
      interruptDownloads(peerId);
      delete peerCandidatesQueueRef.current[peerId];
      if (item.dc) {
        try { item.dc.close(); } catch (e) {}
        item.dc = null;
      }
      if (item.pc) {
        try { item.pc.close(); } catch (e) {}
        item.pc = null as any;
      }
      item.connectionState = "new";
      updatePeersState();
    }
  };

  // 2. Full peer departure (CALLED ONLY WHEN SERVER CONFIRMS PEER_LEFT)
  const handlePeerLeft = (peerId: string) => {
    resetPeerConnection(peerId);
    delete peersRef.current[peerId];
    delete reconnectThrottleRef.current[peerId];
    for (const file of Object.values(receivingFilesRef.current)) {
      if (file.senderId === peerId) delete receivingFilesRef.current[file.fileId];
    }
    for (const [fileId, owner] of downloaded.current) {
      if (owner === peerId) downloaded.current.delete(fileId);
    }

    // Delete files owned by this sender from IndexedDB
    deleteSenderFiles(peerId).catch(() => {});

    // Purge messages sent by this departed sender from room history
    chatHistoryRef.current = chatHistoryRef.current.filter((m) => m.senderId !== peerId);

    // Notify UI that peer departed so their shared files and messages vanish from the chat
    if (onPeerDisconnectedRef.current) {
      onPeerDisconnectedRef.current(peerId);
    }

    updatePeersState();
  };

  const createPeerConnection = (remoteId: string, identity: string, avatar: string, isInitiator: boolean): RTCPeerConnection => {
    const pc = new RTCPeerConnection({
      iceServers: iceServersRef.current || iceServers,
      iceCandidatePoolSize: 2,
    });
    if (!peerCandidatesQueueRef.current[remoteId]) {
      peerCandidatesQueueRef.current[remoteId] = [];
    }

    peersRef.current[remoteId] = {
      pc,
      dc: null,
      identity,
      avatar,
      connectionState: "new",
    };

    pc.onconnectionstatechange = () => {
      if (peersRef.current[remoteId]?.pc === pc) {
        console.log(`[P2P] Peer ${remoteId} connectionState changed to:`, pc.connectionState);
        if (pc.connectionState === "connected") {
          peersRef.current[remoteId].connectionState = "connected";
        }
        updatePeersState();
      }
    };

    pc.onicecandidate = (event) => {
      if (event.candidate && peersRef.current[remoteId]?.pc === pc) {
        sendMessage("SIGNAL", {
          targetId: remoteId,
          signal: {
            type: "ice-candidate",
            data: event.candidate,
          },
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (peersRef.current[remoteId]?.pc === pc) {
        const ice = pc.iceConnectionState;
        if (ice === "connected" || ice === "completed") {
          peersRef.current[remoteId].connectionState = "connected";
        } else if (peersRef.current[remoteId].dc?.readyState !== "open") {
          peersRef.current[remoteId].connectionState = ice;
        }
        updatePeersState();

        // If connection failed or disconnected, trigger automatic recovery
        if ((ice === "failed" || ice === "disconnected") && peersRef.current[remoteId].dc?.readyState !== "open") {
          console.warn(`[P2P] Connection with ${remoteId} is ${ice}. Initiating recovery...`);
          const isInitiator = myPeerId() > remoteId;
          if (isInitiator) {
            setTimeout(() => {
              if (peersRef.current[remoteId]?.pc === pc && peersRef.current[remoteId].dc?.readyState !== "open") {
                reconnectPeer(remoteId);
              }
            }, 1500);
          } else {
            sendMessage("SIGNAL", {
              targetId: remoteId,
              signal: { type: "reconnect-request" },
            });
          }
        }
      }
    };

    if (isInitiator) {
      // Create DataChannel
      const dc = pc.createDataChannel("nukechat-channel", { ordered: true });
      peersRef.current[remoteId].dc = dc;
      setupDataChannel(remoteId, dc);
    } else {
      // Listen for incoming DataChannel
      pc.ondatachannel = (event) => {
        if (peersRef.current[remoteId]?.pc !== pc) return;
        peersRef.current[remoteId].dc = event.channel;
        setupDataChannel(remoteId, event.channel);
      };
    }

    return pc;
  };

  const receiveFileOffer = async (offer: FileOfferPayload & { timestamp?: number }, senderId: string) => {
    if (!offer || !peersRef.current[senderId] || typeof offer.fileId !== "string" || !offer.fileId ||
        typeof offer.name !== "string" || typeof offer.mimeType !== "string" ||
        !Number.isSafeInteger(offer.size) || offer.size < 0 || offer.size > MAX_FILE_SIZE_BYTES ||
        offer.totalChunks !== Math.ceil(offer.size / CHUNK_SIZE) ||
        (offer.hash !== undefined && offer.hash !== "" &&
          (typeof offer.hash !== "string" || !/^[a-f0-9]{64}$/i.test(offer.hash))) ||
        receivingFilesRef.current[offer.fileId] || downloaded.current.has(offer.fileId)) return;

    const senderName = peersRef.current[senderId].identity || "Unknown Peer";
    const file: ReceivingFile = {
      ...offer, senderName, senderId, pending: new Set(), received: new Set(), requested: false,
    };
    receivingFilesRef.current[offer.fileId] = file;
    try {
      await storeFileMetadata({
        fileId: offer.fileId, name: offer.name, size: offer.size, mimeType: offer.mimeType,
        totalChunks: offer.totalChunks, hash: offer.hash || "", senderId,
      });
      if (receivingFilesRef.current[offer.fileId] !== file) return;
      onFileOfferedRef.current({
        fileId: offer.fileId, name: offer.name, size: offer.size, mimeType: offer.mimeType,
        senderId, senderName, timestamp: offer.timestamp || Date.now(),
      });
    } catch (error) {
      if (receivingFilesRef.current[offer.fileId] !== file) return;
      delete receivingFilesRef.current[offer.fileId];
      setFileError("Could not store the file offer. Check browser storage and ask the sender to share it again.");
      console.error("[P2P] Failed to store file offer:", error);
    }
  };

  const setupDataChannel = (remoteId: string, dc: RTCDataChannel) => {
    dc.binaryType = "arraybuffer";
    let hasOpened = false;

    const handleChannelOpen = () => {
      if (hasOpened || peersRef.current[remoteId]?.dc !== dc) return;
      hasOpened = true;

      console.log(`[P2P] Data Channel with ${remoteId} opened! readyState:`, dc.readyState);
      if (peersRef.current[remoteId]) {
        peersRef.current[remoteId].connectionState = "connected";
      }
      updatePeersState();

      const frameLimit = Math.min(65536, peersRef.current[remoteId].pc.sctp?.maxMessageSize || 65536);
      // Send existing messages to the newly connected peer.
      if (chatHistoryRef.current.length > 0) {
        sendBatches(dc, "CHAT_HISTORY", chatHistoryRef.current, frameLimit);
      }

      // 2. If this client is hosting any files, send the file catalog to the newly connected peer!
      const hostedFiles = Object.values(myHostedFilesRef.current);
      if (hostedFiles.length > 0) {
        const catalog = hostedFiles.map((h) => ({
          fileId: h.fileId,
          name: h.name,
          size: h.size,
          mimeType: h.mimeType,
          totalChunks: h.totalChunks,
          hash: h.hash,
          senderId: myPeerId(),
          timestamp: h.timestamp,
        }));

        sendBatches(dc, "FILE_CATALOG", catalog, frameLimit);
      }
    };

    dc.onopen = handleChannelOpen;

    dc.onerror = (err) => {
      console.warn(`[P2P] Data Channel error with ${remoteId}:`, err);
      updatePeersState();
    };

    dc.onclose = () => {
      if (peersRef.current[remoteId]?.dc !== dc) return;
      interruptDownloads(remoteId);
      console.log(`[P2P] Data Channel with ${remoteId} closed.`);
      updatePeersState();
    };

    // Race condition guard: if channel is already open when ondatachannel caught
    if (dc.readyState === "open") {
      handleChannelOpen();
    }

    dc.onmessage = async (event) => {
      if (peersRef.current[remoteId]?.dc !== dc) return;
      if (typeof event.data === "string") {
        try {
          const envelope = JSON.parse(event.data);

          if (envelope.type === "PING") {
            return;
          }

          if (envelope.type === "TEXT") {
            const msg: P2PTextMessage = {
              messageId: envelope.messageId,
              senderId: remoteId,
              senderName: envelope.senderName || peersRef.current[remoteId]?.identity || "Unknown Peer",
              avatar: envelope.avatar || peersRef.current[remoteId]?.avatar || "",
              text: envelope.text,
              timestamp: envelope.timestamp || Date.now(),
            };
            if (!chatHistoryRef.current.some((m) => m.messageId === msg.messageId)) {
              chatHistoryRef.current.push(msg);
            }
            onTextReceivedRef.current(msg);
          } else if (envelope.type === "CHAT_HISTORY") {
            const history = (envelope.payload || []) as P2PTextMessage[];
            history.forEach((msg) => {
              if (msg.senderId !== myPeerId() && !peersRef.current[msg.senderId]) return;
              if (!chatHistoryRef.current.some((m) => m.messageId === msg.messageId)) {
                chatHistoryRef.current.push(msg);
              }
              onTextReceivedRef.current({
                messageId: msg.messageId,
                senderId: msg.senderId,
                senderName: msg.senderName || "Unknown Peer",
                avatar: msg.avatar,
                text: msg.text,
                timestamp: msg.timestamp,
              });
            });
          } else if (envelope.type === "FILE_OFFER") {
            await receiveFileOffer(envelope.payload, remoteId);
          } else if (envelope.type === "FILE_CATALOG") {
            for (const offer of envelope.payload || []) {
              if (peersRef.current[remoteId]?.dc !== dc) break;
              await receiveFileOffer(offer, remoteId);
            }
          } else if (envelope.type === "FILE_REQUEST" || envelope.type === "FILE_ACCEPT") {
            const { fileId } = envelope.payload;
            startFileChunking(fileId, remoteId);
          }
        } catch (e) {
          console.error("[P2P] Error handling channel message:", e);
        }
      } else if (event.data instanceof ArrayBuffer) {
        // Handle Binary Chunk
        await handleIncomingChunk(event.data, remoteId);
      }
    };
  };

  // WebRTC Signaling routing (SDP offer/answer and ICE candidates with queueing)
  const handleSignal = async (senderId: string, signal: any) => {
    let item = peersRef.current[senderId];
    // RoomDO orders a roster update before signaling. Ignore late frames after departure.
    if (!item || senderId === myPeerId()) return;

    if (!item || !item.pc || item.pc.connectionState === "closed") {
      const identity = item?.identity || "Connecting Peer";
      const avatar = item?.avatar || "";
      createPeerConnection(senderId, identity, avatar, false);
      item = peersRef.current[senderId];
    }

    const { type, data } = signal;

    if (type === "reconnect-request") {
      console.log(`[P2P] Peer ${senderId} requested reconnection.`);
      reconnectPeer(senderId);
      return;
    }

    // High-Availability Fallback: If WebRTC DataChannel is negotiating or blocked, receive message via signaling relay
    if (type === "p2p-relay-text") {
      const incomingMsg: P2PTextMessage = { ...data, senderId };
      if (!incomingMsg || !incomingMsg.messageId) return;
      // Deduplicate: ignore if already received over DataChannel
      if (chatHistoryRef.current.some((m) => m.messageId === incomingMsg.messageId)) return;
      chatHistoryRef.current.push(incomingMsg);
      if (onTextReceivedRef.current) {
        onTextReceivedRef.current(incomingMsg);
      }
      return;
    }

    if (type === "p2p-relay-file-offer") {
      await receiveFileOffer(data, senderId);
      return;
    }

    if (type === "sdp-offer") {
      try {
        const isCollision = item.pc.signalingState !== "stable";
        if (isCollision) {
          const isPolite = myPeerId() < senderId;
          if (!isPolite) {
            console.warn(`[P2P] Glare detected, ignoring offer from ${senderId} as impolite peer`);
            return;
          }
          console.log(`[P2P] Glare detected, rolling back local description as polite peer for ${senderId}`);
          try {
            await item.pc.setLocalDescription({ type: "rollback" });
          } catch (e) {}
        }

        await item.pc.setRemoteDescription(new RTCSessionDescription(data));
        // Flush queued ICE candidates
        const queue = peerCandidatesQueueRef.current[senderId] || [];
        while (queue.length > 0) {
          const candidate = queue.shift();
          if (candidate && candidate.candidate) {
            try {
              await item.pc.addIceCandidate(new RTCIceCandidate(candidate));
            } catch (err) {
              console.warn("[P2P] Failed adding queued candidate:", err);
            }
          }
        }

        if (item.pc.signalingState !== "have-remote-offer") {
          console.warn(`[P2P] Skipping answer; state is: ${item.pc.signalingState}`);
          return;
        }

        const answer = await item.pc.createAnswer();
        if (item.pc.signalingState !== "have-remote-offer") {
          console.warn(`[P2P] State changed to ${item.pc.signalingState} during createAnswer, skipping setLocalDescription`);
          return;
        }
        await item.pc.setLocalDescription(answer);

        sendMessage("SIGNAL", {
          targetId: senderId,
          signal: {
            type: "sdp-answer",
            data: answer,
          },
        });
      } catch (e) {
        console.error("[P2P] Error handling sdp-offer:", e);
      }
    } else if (type === "sdp-answer") {
      try {
        if (item.pc.signalingState !== "have-local-offer") {
          console.warn(`[P2P] Ignoring sdp-answer in state ${item.pc.signalingState}`);
          return;
        }
        await item.pc.setRemoteDescription(new RTCSessionDescription(data));
        // Flush queued ICE candidates
        const queue = peerCandidatesQueueRef.current[senderId] || [];
        while (queue.length > 0) {
          const candidate = queue.shift();
          if (candidate && candidate.candidate) {
            try {
              await item.pc.addIceCandidate(new RTCIceCandidate(candidate));
            } catch (err) {
              console.warn("[P2P] Failed adding queued candidate:", err);
            }
          }
        }
      } catch (e) {
        console.error("[P2P] Error handling sdp-answer:", e);
      }
    } else if (type === "ice-candidate") {
      if (!data || data.candidate === "") return;
      if (!item.pc || !item.pc.remoteDescription || !item.pc.remoteDescription.type) {
        if (!peerCandidatesQueueRef.current[senderId]) {
          peerCandidatesQueueRef.current[senderId] = [];
        }
        peerCandidatesQueueRef.current[senderId].push(data);
      } else {
        try {
          await item.pc.addIceCandidate(new RTCIceCandidate(data));
        } catch (err) {
          console.warn("[P2P] Error adding ICE candidate:", err);
        }
      }
    }
  };

  // Parse Binary Data Channel Packets with Length-Prefixed Framing
  const handleIncomingChunk = async (buffer: ArrayBuffer, senderId: string) => {
    const enc = new TextDecoder();
    const u8 = new Uint8Array(buffer);

    // Header structure:
    // Byte 0: idLen (length of fileId string)
    // Bytes 1..1+idLen: fileId string
    // Bytes 1+idLen..5+idLen: chunkIndex (Uint32, little-endian)
    // Bytes 5+idLen..end: chunk payload
    const idLen = u8[0];
    if (!idLen || buffer.byteLength < 1 + idLen + 4) return;

    const fileId = enc.decode(u8.slice(1, 1 + idLen));
    const view = new DataView(buffer, 1 + idLen, 4);
    const chunkIndex = view.getUint32(0, true);

    const chunkData = buffer.slice(1 + idLen + 4);

    const fileMeta = receivingFilesRef.current[fileId];
    if (!fileMeta?.requested || fileMeta.senderId !== senderId ||
        chunkIndex >= fileMeta.totalChunks || fileMeta.received.has(chunkIndex) ||
        fileMeta.pending.has(chunkIndex) ||
        chunkData.byteLength !== Math.min(CHUNK_SIZE, fileMeta.size - chunkIndex * CHUNK_SIZE)) return;

    // Reserve the index before storage, but count it only when the write commits.
    fileMeta.pending.add(chunkIndex);
    try {
      await storeChunk(fileId, chunkIndex, chunkData);
      if (receivingFilesRef.current[fileId] !== fileMeta) return;
      fileMeta.pending.delete(chunkIndex);
      fileMeta.received.add(chunkIndex);
      const progress = fileMeta.received.size;
      if (progressChanged(progress, fileMeta.totalChunks)) {
        setFileProgress(prev => ({
          ...prev, [fileId]: { name: fileMeta.name, progress, total: fileMeta.totalChunks, isSending: false },
        }));
      }

      if (progress === fileMeta.totalChunks) {
        const parts = await getFileChunks(fileId, fileMeta.totalChunks);
        if (receivingFilesRef.current[fileId] !== fileMeta) return;
        const blob = new Blob(parts, { type: fileMeta.mimeType });
        await completeDownload(fileMeta, blob);
      }
    } catch (error) {
      failDownload(fileMeta, error);
    }
  };

  const failDownload = (meta: ReceivingFile, error: unknown) => {
    if (receivingFilesRef.current[meta.fileId] !== meta) return;
    receivingFilesRef.current[meta.fileId] = { ...meta, pending: new Set(), received: new Set(), requested: false };
    clearProgress(meta.fileId);
    setFileError("Could not save or verify " + meta.name + ". Retry the download.");
    console.error("[P2P] Download interrupted:", error);
  };

  const completeDownload = async (meta: ReceivingFile, blob: Blob) => {
    const { fileId, name, size, mimeType, senderId, senderName } = meta;
    if (blob.size !== size) throw new Error("Incomplete file");
    if (meta.hash && await fileChecksum(blob) !== meta.hash.toLowerCase()) throw new Error("File checksum mismatch");
    if (receivingFilesRef.current[fileId] !== meta) return;
    onFileReceivedRef.current({
      fileId, name, size, mimeType, senderId, senderName, blobUrl: URL.createObjectURL(blob),
      timestamp: Date.now(), checksumVerified: !!meta.hash,
    });
    downloaded.current.set(fileId, senderId);
    delete receivingFilesRef.current[fileId];
    clearProgress(fileId);
  };

  // Chunking and transmission loop (32KB chunks) with backpressure support and length-prefixed headers
  const startFileChunking = (fileId: string, targetPeerId: string) => {
    const hosted = myHostedFilesRef.current[fileId];
    if (!hosted) {
      console.warn(`[P2P] Requested file ${fileId} not found in myHostedFilesRef.`);
      return;
    }

    const file = hosted.file;
    const totalChunks = hosted.totalChunks;
    const channel = peersRef.current[targetPeerId]?.dc;
    if (!channel || channel.readyState !== "open" || totalChunks === 0) return;
    channel.bufferedAmountLowThreshold = 128 * 1024;
    let currentChunk = 0;
    const reader = new FileReader();
    reader.onerror = () => clearProgress(fileId);
    const fileIdBytes = new TextEncoder().encode(fileId);
    const header = new Uint8Array(1 + fileIdBytes.length + 4);
    header[0] = fileIdBytes.length;
    header.set(fileIdBytes, 1);
    const view = new DataView(header.buffer);

    const sendNextChunk = () => {
      const item = peersRef.current[targetPeerId];
      if (item?.dc !== channel || channel.readyState !== "open") {
        console.warn(`[P2P] Transfer aborted - peer ${targetPeerId} disconnected.`);
        clearProgress(fileId);
        return;
      }

      // Follow the channel's drain event. Timers in inactive tabs can be
      // throttled for seconds at a time, even on a fast local connection.
      if (item.dc.bufferedAmount > 256 * 1024) {
        waitForDrain(channel, sendNextChunk);
        return;
      }

      const start = currentChunk * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, file.size);
      const slice = file.slice(start, end);

      reader.onload = (e) => {
        if (item.dc !== channel || channel.readyState !== "open") {
          clearProgress(fileId);
          return;
        }

        const rawData = e.target?.result as ArrayBuffer;

        view.setUint32(1 + fileIdBytes.length, currentChunk, true);

        const packet = new Uint8Array(header.length + rawData.byteLength);
        packet.set(header, 0);
        packet.set(new Uint8Array(rawData), header.length);

        try {
          item.dc.send(packet.buffer);
          currentChunk += 1;

          if (progressChanged(currentChunk, totalChunks)) {
            const progress = currentChunk;
            setFileProgress(prev => ({
              ...prev, [fileId]: { name: file.name, progress, total: totalChunks, isSending: true },
            }));
          }

          if (currentChunk < totalChunks) {
            // FileReader completes asynchronously and already yields between chunks.
            sendNextChunk();
          } else {
            console.log(`[P2P] Finished sending file ${file.name} to ${targetPeerId}`);
            clearProgress(fileId);
          }
        } catch (err) {
          clearProgress(fileId);
          console.error(`[P2P] Channel error sending chunk ${currentChunk}:`, err);
        }
      };

      reader.readAsArrayBuffer(slice);
    };

    sendNextChunk();
  };

  // Public: Send P2P Text (Attempts direct WebRTC DataChannel, with instant WebSocket relay fallback)
  const sendP2PText = (text: string, senderName: string = "User", avatar: string = "") => {
    const messageId = safeRandomUUID();
    const now = Date.now();
    const msgObj: P2PTextMessage = {
      messageId,
      senderId: myPeerId(),
      senderName,
      avatar,
      text,
      timestamp: now,
    };

    chatHistoryRef.current.push(msgObj);

    const payload = JSON.stringify({
      type: "TEXT",
      ...msgObj,
    });

    Object.keys(peersRef.current).forEach((peerId) => {
      const item = peersRef.current[peerId];
      // 1. Direct WebRTC DataChannel (Primary)
      if (item && item.dc && item.dc.readyState === "open") {
        try {
          item.dc.send(payload);
          return;
        } catch (e) {
          console.warn(`[P2P] Failed to send over open DataChannel to ${peerId}, falling back to relay:`, e);
        }
      }

      // 2. Immediate WebSocket Relay Fallback
      // If WebRTC is connecting, recovering, or restricted by carrier NAT, relay immediately
      sendMessage("SIGNAL", {
        targetId: peerId,
        signal: {
          type: "p2p-relay-text",
          data: msgObj,
        },
      });
    });

    return messageId;
  };

  // Public: Send P2P File (Hosts file in memory for duration of room and broadcasts offer)
  const sendP2PFile = async (file: File) => {
    if (file.size > MAX_FILE_SIZE_BYTES) return;
    const hosted = myHostedFilesRef.current;
    setFileError("");
    let hash: string;
    try {
      hash = await fileChecksum(file);
    } catch {
      if (hosted === myHostedFilesRef.current) setFileError("Could not read or checksum this file. Use HTTPS or localhost and try again.");
      return;
    }
    if (hosted !== myHostedFilesRef.current) return;
    const fileId = safeRandomUUID();
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    const now = Date.now();

    // Retain file handle in persistent host registry
    myHostedFilesRef.current[fileId] = {
      fileId,
      file,
      name: file.name,
      size: file.size,
      mimeType: file.type,
      totalChunks,
      hash,
      timestamp: now,
    };

    const offerPayload = {
      fileId,
      name: file.name,
      size: file.size,
      mimeType: file.type,
      totalChunks,
      hash,
      timestamp: now,
    };

    // Broadcast file offer to all currently connected peers (DataChannel + Relay fallback)
    Object.keys(peersRef.current).forEach((peerId) => {
      const item = peersRef.current[peerId];
      if (item && item.dc && item.dc.readyState === "open") {
        try {
          item.dc.send(
            JSON.stringify({
              type: "FILE_OFFER",
              payload: offerPayload,
            })
          );
          return;
        } catch (e) {}
      }

      // Relay file offer via WebSocket so peer sees the downloadable file card even during WebRTC setup
      sendMessage("SIGNAL", {
        targetId: peerId,
        signal: {
          type: "p2p-relay-file-offer",
          data: offerPayload,
        },
      });
    });

    return {
      fileId,
      name: file.name,
      size: file.size,
      mimeType: file.type,
      timestamp: now,
    };
  };

  // Public: Request to download a file from a peer via WebRTC
  const requestP2PFile = (fileId: string, senderId: string) => {
    const item = peersRef.current[senderId];
    if (!item || !item.dc || item.dc.readyState !== "open") {
      console.warn(`[P2P] Cannot request file ${fileId} - peer ${senderId} not connected or channel not open.`);
      return false;
    }

    const meta = receivingFilesRef.current[fileId];
    if (!meta || meta.senderId !== senderId || meta.requested) return false;
    setFileError("");
    if (meta.size === 0) {
      meta.requested = true;
      void completeDownload(meta, new Blob([], { type: meta.mimeType })).catch(error => failDownload(meta, error));
      return true;
    }
    try {
      item.dc.send(JSON.stringify({ type: "FILE_REQUEST", payload: { fileId } }));
      meta.requested = true;
      setFileProgress(prev => ({
        ...prev, [fileId]: { name: meta.name, progress: 0, total: meta.totalChunks, isSending: false },
      }));
      return true;
    } catch {
      return false;
    }
  };

  const initiatePeerConnection = (peerId: string, identity?: string, avatar?: string) => {
    const existing = peersRef.current[peerId];
    const finalIdentity = identity || existing?.identity || "Connecting Peer";
    const finalAvatar = avatar || existing?.avatar || "";

    if (existing && existing.pc) {
      const pcState = existing.pc.connectionState;
      const iceState = existing.pc.iceConnectionState;
      // If peer is already connecting or connected, do NOT recreate or interrupt it!
      if (
        (existing.dc && existing.dc.readyState === "open") ||
        pcState === "connected" ||
        pcState === "connecting" ||
        iceState === "connected" ||
        iceState === "completed" ||
        iceState === "checking"
      ) {
        return;
      }
      resetPeerConnection(peerId);
    }

    try {
      const pc = createPeerConnection(peerId, finalIdentity, finalAvatar, true);
      pc.createOffer()
        .then((offer) => {
          if (peersRef.current[peerId]?.pc !== pc || pc.signalingState !== "stable") {
            console.warn(`[P2P] Skipping offer setLocalDescription; state is ${pc.signalingState}`);
            return;
          }
          return pc.setLocalDescription(offer).then(() => {
            if (peersRef.current[peerId]?.pc !== pc) return;
            sendMessage("SIGNAL", {
              targetId: peerId,
              signal: {
                type: "sdp-offer",
                data: offer,
              },
            });
          });
        })
        .catch((err) => {
          console.error(`[P2P] Failed creating offer for ${peerId}:`, err);
        });
    } catch (err) {
      console.error(`[P2P] Peer connection setup error:`, err);
    }
  };

  // Manual or automatic single peer reconnect with debouncing and native iceRestart
  const reconnectPeer = (peerId: string) => {
    const now = Date.now();
    if (now - (reconnectThrottleRef.current[peerId] || 0) < 3500) {
      return;
    }
    reconnectThrottleRef.current[peerId] = now;

    console.log(`[P2P] Reconnecting peer ${peerId}...`);
    const existing = peersRef.current[peerId];
    const isInitiator = myPeerId() > peerId;

    if (isInitiator) {
      // 1. If existing RTCPeerConnection is intact, attempt non-destructive native iceRestart first
      if (existing?.pc?.signalingState === "stable" && existing.dc?.readyState !== "closed") {
        console.log(`[P2P] Initiating native iceRestart offer for ${peerId}...`);
        const pc = existing.pc;
        pc
          .createOffer({ iceRestart: true })
          .then((offer) => {
            if (peersRef.current[peerId]?.pc !== pc || pc.signalingState !== "stable") return;
            return pc.setLocalDescription(offer).then(() => {
              if (peersRef.current[peerId]?.pc !== pc) return;
              sendMessage("SIGNAL", {
                targetId: peerId,
                signal: {
                  type: "sdp-offer",
                  data: offer,
                },
              });
            });
          })
          .catch((err) => {
            if (peersRef.current[peerId]?.pc !== pc) return;
            console.warn(`[P2P] Native iceRestart failed for ${peerId}, falling back to hard reset:`, err);
            resetPeerConnection(peerId);
            initiatePeerConnection(peerId, existing?.identity, existing?.avatar);
          });
        return;
      }

      // 2. Hard reset if connection was closed or in unrecoverable state
      resetPeerConnection(peerId);
      initiatePeerConnection(peerId, existing?.identity, existing?.avatar);
    } else {
      sendMessage("SIGNAL", {
        targetId: peerId,
        signal: { type: "reconnect-request" },
      });
    }
  };

  // Reconnect all peers that are not in open state
  const reconnectAll = () => {
    console.log("[P2P] Reconnecting all inactive peers...");
    Object.keys(peersRef.current).forEach((peerId) => {
      const item = peersRef.current[peerId];
      const isConnected = item.dc?.readyState === "open";
      if (!isConnected) {
        reconnectPeer(peerId);
      }
    });
  };

  // Public: Coordinate join checklist updates
  const handleRoomJoined = (
    joiningId: string, identity: string, avatar: string, list: any[],
    assignedId?: string, reconnectingIds: string[] = []
  ) => {
    // The private join confirmation can run before React commits the new ID.
    if (assignedId) selfPublicIdRef.current = assignedId;
    const self = myPeerId();
    // A snapshot can exclude peers still within the server's reconnect grace.
    // Keep their history and files until a definitive departure.
    const activeIds = new Set((list || []).map((p) => p.id));
    Object.keys(peersRef.current).forEach((peerId) => {
      if (!activeIds.has(peerId) && !reconnectingIds.includes(peerId)) {
        handlePeerLeft(peerId);
      } else if (peerId === joiningId || joiningId === self || !activeIds.has(peerId)) {
        // Both ends reset when one rejoins, even when this side initiated the offer.
        resetPeerConnection(peerId);
      }
    });

    // 3. Register any new peers
    list.forEach((item) => {
      if (item.id === self) return;
      const existing = peersRef.current[item.id];
      if (existing) {
        existing.identity = item.identity;
        existing.avatar = item.avatar;
      } else {
        peersRef.current[item.id] = {
          pc: null as any,
          dc: null,
          identity: item.identity,
          avatar: item.avatar,
          connectionState: "new",
        };
      }
    });

    // Both sides compare the same public IDs when electing the initiator.
    list.forEach((p) => {
      if (p.id !== self) {
        const isInitiator = self > p.id;
        const existing = peersRef.current[p.id];
        const isConnected = existing && (
          (existing.dc && existing.dc.readyState === "open") ||
          existing.connectionState === "connected" ||
          existing.connectionState === "completed"
        );

        if (isInitiator && !isConnected) {
          console.log(`[P2P] Deterministic initiator for peer ${p.id}: initiating connection offer.`);
          initiatePeerConnection(p.id, p.identity, p.avatar);
        } else if (!isInitiator) {
          console.log(`[P2P] Deterministic responder for peer ${p.id}: awaiting offer from peer.`);
        }
      }
    });

    updatePeersState();
  };

  // Periodic heartbeat / state sync to ensure UI reflects DataChannel state immediately
  useEffect(() => {
    const interval = setInterval(() => {
      if (Object.keys(peersRef.current).length > 0) {
        updatePeersState();
      }
    }, 1500);
    return () => clearInterval(interval);
  }, []);

  // Send NAT keepalive PING every 4s across all open DataChannels
  useEffect(() => {
    const pingInterval = setInterval(() => {
      const pingPayload = JSON.stringify({ type: "PING" });
      Object.keys(peersRef.current).forEach((peerId) => {
        const item = peersRef.current[peerId];
        if (item.dc && item.dc.readyState === "open") {
          try {
            item.dc.send(pingPayload);
          } catch (e) {}
        }
      });
    }, 4000);

    return () => clearInterval(pingInterval);
  }, []);

  // Close all connections on unmount
  useEffect(() => {
    return () => {
      Object.keys(peersRef.current).forEach((id) => {
        resetPeerConnection(id);
      });
      peersRef.current = {};
      myHostedFilesRef.current = {};
      receivingFilesRef.current = Object.create(null);
    };
  }, []);

  return {
    activePeers,
    fileProgress,
    fileError,
    sendP2PText,
    sendP2PFile,
    requestP2PFile,
    handleSignal,
    handleRoomJoined,
    handlePeerLeft,
    reconnectPeer,
    reconnectAll,
  };
};
