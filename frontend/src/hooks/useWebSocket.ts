import { useEffect, useRef, useState, useCallback } from "react";
import { WsEnvelope, WsEventType } from "../../../shared/types";

interface UseWebSocketProps {
  roomCode: string;
  sessionId: string;
  identityName: string;
  avatarUrl: string;
  onMessageReceived: (envelope: WsEnvelope) => void;
  onRoomNuked: () => void;
  onRoomExpired: () => void;
  backendUrl: string;
  isMeet?: boolean;
  hostKey?: string;
}

export const useWebSocket = ({
  roomCode,
  sessionId,
  identityName,
  avatarUrl,
  onMessageReceived,
  onRoomNuked,
  onRoomExpired,
  backendUrl,
  isMeet = false,
  hostKey = "",
}: UseWebSocketProps) => {
  const [isConnected, setIsConnected] = useState(false);
  const [isLocalDaemon, setIsLocalDaemon] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  // BUG-004 fix: track the server-assigned publicId so the frontend never needs to expose
  // sessionId to other peers. selfPublicId is what appears in senderId of outgoing broadcasts.
  const [selfPublicId, setSelfPublicId] = useState<string | null>(null);
  const selfPublicIdRef = useRef<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const pingIntervalRef = useRef<any>(null);
  const reconnectTimeoutRef = useRef<any>(null);
  const reconnectAttemptsCounter = useRef(0);

  const isMountedRef = useRef(true);
  const generation = useRef(0);

  // Store callbacks in mutable refs to prevent reference changes from restarting the WebSocket
  const onMessageRef = useRef(onMessageReceived);
  const onNukeRef = useRef(onRoomNuked);
  const onExpireRef = useRef(onRoomExpired);

  useEffect(() => {
    onMessageRef.current = onMessageReceived;
    onNukeRef.current = onRoomNuked;
    onExpireRef.current = onRoomExpired;
  }, [onMessageReceived, onRoomNuked, onRoomExpired]);

  const probeLocalDaemon = useCallback(async (): Promise<string | null> => {
    if (typeof window === "undefined") return null;

    const isHttps = window.location.protocol === "https:";
    const isLocalOrigin =
      window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1" ||
      window.location.port === "8080" ||
      window.location.port === "8443";

    const candidates: string[] = [];
    if (isLocalOrigin) {
      candidates.push(window.location.origin);
    }

    // Check if user or previous session saved a custom Host IP on this Wi-Fi
    const customHostIp = typeof localStorage !== "undefined" ? localStorage.getItem("nukechat_custom_host_ip") : null;
    if (customHostIp && customHostIp.trim()) {
      const cleanIp = customHostIp.trim().replace(/^https?:\/\//, "").replace(/:\d+$/, "");
      if (!isHttps) {
        candidates.push(`http://${cleanIp}:8080`);
      }
      candidates.push(`https://${cleanIp.replace(/\./g, "-")}.sslip.io:8443`);
    }

    if (!isHttps) {
      candidates.push("http://localhost:8080");
      candidates.push("http://192.168.43.1:8080");
      candidates.push("http://172.20.10.1:8080");
    } else {
      candidates.push("https://localhost:8443");
      candidates.push("https://192-168-43-1.sslip.io:8443");
      candidates.push("https://172-20-10-1.sslip.io:8443");
    }

    for (const origin of candidates) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 700);
        const res = await fetch(`${origin}/api/discover`, { signal: controller.signal });
        clearTimeout(timeout);
        if (res.ok) {
          const data = await res.json();
          if (data && data.success) {
            console.log("[WebSocket] Discovered local offline daemon at:", origin);
            if (data.hostIp && typeof localStorage !== "undefined") {
              localStorage.setItem("nukechat_custom_host_ip", data.hostIp);
            }
            return origin;
          }
        }
      } catch (e) {}
    }
    return null;
  }, []);

  const connect = useCallback((preferCloud = false) => {
    if (!isMountedRef.current) return;
    const attempt = ++generation.current;
    clearTimeout(reconnectTimeoutRef.current);
    clearInterval(pingIntervalRef.current);
    setIsConnected(false);
    if (wsRef.current) {
      const previous = wsRef.current;
      wsRef.current = null;
      previous.close();
    }

    // Offline hosts register the room before useLocalMeet asks us to reconnect.
    const offlineRoom = isMeet && localStorage.getItem(`nukechat_offline_meet_${roomCode}`) === "true";
    const pendingSync = offlineRoom && hostKey;
    const isOffline = !!pendingSync || (typeof navigator !== "undefined" && navigator.onLine === false);

    const setupSocket = (targetWsUrl: string, isLocal: boolean) => {
      if (attempt !== generation.current) return;
      try {
        const ws = new WebSocket(targetWsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          if (wsRef.current !== ws) return;
          setIsLocalDaemon(isLocal);
          setConnectionError(null);
          reconnectAttemptsCounter.current = 0;
          
          // Exercise the upstream path even for a passive viewer, then keep it alive.
          if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
          const heartbeat = () => {
            if (wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: WsEventType.HEARTBEAT, senderId: sessionId, timestamp: Date.now(), payload: {} }));
            }
          };
          heartbeat();
          pingIntervalRef.current = setInterval(heartbeat, 40000);
        };

        ws.onmessage = (event) => {
          if (wsRef.current !== ws) return;
          try {
            const envelope: WsEnvelope = JSON.parse(event.data);

            // A reconnect may assign a new public ID. Ignore roster broadcasts for other users.
            if (envelope.type === WsEventType.ROOM_JOINED && envelope.payload?.selfPublicId) {
              const pid = envelope.payload.selfPublicId as string;
              selfPublicIdRef.current = pid;
              setSelfPublicId(pid);
              setIsConnected(true);
              if (!isLocal && offlineRoom) localStorage.removeItem(`nukechat_offline_meet_${roomCode}`);
            }

            if (envelope.type === "ROOM_NUKED") {
              onNukeRef.current();
              closeAll();
            } else if (envelope.type === "ROOM_EXPIRED") {
              onExpireRef.current();
              closeAll();
            } else {
              onMessageRef.current(envelope);
            }
          } catch (err) {
            // Ignore parse errors
          }
        };

        ws.onclose = (event) => {
          if (wsRef.current !== ws) return;
          wsRef.current = null;
          setIsConnected(false);
          clearInterval(pingIntervalRef.current);
          
          if (!isMountedRef.current) return;
          if (event.reason === "ROOM_NUKED" || event.reason === "ROOM_EXPIRED") {
            if (event.reason === "ROOM_NUKED") onNukeRef.current();
            else onExpireRef.current();
            return;
          }
          if (event.code === 1000 || event.code >= 4000) {
            setConnectionError(event.reason === "Session Replaced" ? "This session opened in another tab." : "The room connection closed.");
            return;
          }

          setConnectionError("Connection interrupted. Retrying…");
          const delay = Math.min(500 * Math.pow(1.3, Math.min(reconnectAttemptsCounter.current, 5)), 3000);
          reconnectAttemptsCounter.current += 1;
          
          if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
          reconnectTimeoutRef.current = setTimeout(() => {
            connect();
          }, delay);
        };

        ws.onerror = () => {
          if (wsRef.current !== ws) return;
          setIsConnected(false);
        };
      } catch (err: any) {
        if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = setTimeout(() => {
          connect();
        }, 3000);
      }
    };

    // If offline or if connection has previously failed, probe local daemon first
    if (isMeet && (isOffline || (!preferCloud && (offlineRoom || reconnectAttemptsCounter.current >= 1)))) {
      probeLocalDaemon().then((localDaemonOrigin) => {
        if (attempt !== generation.current) return;
        if (localDaemonOrigin) {
          const localWsBase = localDaemonOrigin.replace(/^http/, "ws");
          const localWsUrl = `${localWsBase}/ws/room/${roomCode}?sessionId=${sessionId}&identity=${encodeURIComponent(
            identityName
          )}&avatar=${encodeURIComponent(avatarUrl)}${hostKey ? `&hostKey=${encodeURIComponent(hostKey)}` : ""}`;
          setupSocket(hostKey ? localWsUrl + "&isHost=true" : localWsUrl, true);
          return;
        }

        if (isOffline) {
          setIsConnected(false);
          return;
        }

        const cloudWsBase = backendUrl.replace(/^http/, "ws");
        const cloudWsUrl = `${cloudWsBase}/ws/room/${roomCode}?sessionId=${sessionId}&identity=${encodeURIComponent(
          identityName
        )}&avatar=${encodeURIComponent(avatarUrl)}${hostKey ? `&hostKey=${encodeURIComponent(hostKey)}` : ""}`;
        setupSocket(cloudWsUrl, false);
      });
      return;
    }

    const cloudWsBase = backendUrl.replace(/^http/, "ws");
    const cloudWsUrl = `${cloudWsBase}/ws/room/${roomCode}?sessionId=${sessionId}&identity=${encodeURIComponent(
      identityName
    )}&avatar=${encodeURIComponent(avatarUrl)}${hostKey ? `&hostKey=${encodeURIComponent(hostKey)}` : ""}`;
    setupSocket(cloudWsUrl, false);
  }, [roomCode, sessionId, identityName, avatarUrl, backendUrl, probeLocalDaemon, isMeet, hostKey]);

  // Immediately reconnect when network connectivity returns
  useEffect(() => {
    const handleOnline = () => {
      if (isMeet) return; // useLocalMeet coordinates WAN recovery after room sync.
      console.log("[WebSocket] Network restored, reconnecting immediately...");
      reconnectAttemptsCounter.current = 0;
      connect();
    };
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("online", handleOnline);
    };
  }, [connect, isMeet]);

  const bcRef = useRef<BroadcastChannel | null>(null);

  useEffect(() => {
    if (isMeet && typeof BroadcastChannel !== "undefined") {
      const bc = new BroadcastChannel(`nukechat_room_bc_${roomCode}`);
      bcRef.current = bc;
      bc.onmessage = (event) => {
        try {
          const envelope: WsEnvelope = event.data;
          // BUG-004: filter out our own BC messages using selfPublicId when available
          const myId = selfPublicIdRef.current || sessionId;
          if (wsRef.current?.readyState === WebSocket.OPEN || !envelope || envelope.senderId === myId) return;
          if (envelope.type === WsEventType.SIGNAL && envelope.payload?.targetId !== myId) return;
          if (envelope.type === WsEventType.MESSAGE_SENT) {
            onMessageRef.current({ ...envelope, type: WsEventType.MESSAGE_BROADCAST });
          } else {
            onMessageRef.current(envelope);
          }
        } catch (e) {
          console.warn("[BC] Error processing broadcast channel event:", e);
        }
      };

      // Announce presence so offline peers / host on local tabs or device detect us immediately
      const announceTimer = setTimeout(() => {
        if (bcRef.current && wsRef.current?.readyState !== WebSocket.OPEN) {
          const myId = selfPublicIdRef.current || sessionId;
          bcRef.current.postMessage({
            type: "PEER_ANNOUNCE",
            senderId: myId,
            timestamp: Date.now(),
            payload: {
              identity: identityName,
              avatar: avatarUrl,
            },
          });
        }
      }, 100);

      return () => {
        clearTimeout(announceTimer);
        if (wsRef.current?.readyState !== WebSocket.OPEN) {
          const id = selfPublicIdRef.current || sessionId;
          bc.postMessage({ type: WsEventType.PEER_LEFT, senderId: id, timestamp: Date.now(), payload: { participantId: id } });
        }
        bc.close();
        bcRef.current = null;
      };
    }
  }, [roomCode, sessionId, identityName, avatarUrl, isMeet]);

  const sendMessage = useCallback((type: string, payload: any) => {
    // BUG-004 fix: use selfPublicId as senderId when available so the server and
    // other peers only see the opaque publicId, never the private sessionId.
    const senderId = selfPublicIdRef.current || sessionId;
    const envelope: WsEnvelope = {
      type: type as any,
      senderId,
      timestamp: Date.now(),
      payload,
    };

    // 1. Send via WebSocket if open
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      try {
        wsRef.current.send(JSON.stringify(envelope));
        return true;
      } catch (e) {}
    }

    // Offline Meet fallback only. Do not duplicate cloud/daemon signals or votes across tabs.
    if (bcRef.current) {
      try {
        bcRef.current.postMessage(envelope);
        return true;
      } catch (e) {}
    }
    return false;
  }, [sessionId]);

  const closeAll = () => {
    generation.current++;
    if (wsRef.current) {
      try {
        if (wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({
              type: WsEventType.ROOM_LEFT,
              senderId: sessionId,
              timestamp: Date.now(),
              payload: {},
            })
          );
        }
      } catch (e) {}
      wsRef.current.close(1000, "Clean Close");
      wsRef.current = null;
    }
    setIsConnected(false);
    clearInterval(pingIntervalRef.current);
    clearTimeout(reconnectTimeoutRef.current);
  };

  useEffect(() => {
    isMountedRef.current = true;
    connect();
    return () => {
      isMountedRef.current = false;
      closeAll();
    };
  }, [connect]);

  const reconnect = useCallback(() => connect(true), [connect]);
  return {
    isConnected,
    isLocalDaemon,
    connectionError,
    sendMessage,
    reconnect,
    selfPublicId,
  };
};
