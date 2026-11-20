import React, { useState, useEffect } from "react";
import { generateIdentity, generateAvatar } from "../../shared/identities";
import { Home } from "./components/Home";
import { CreateRoom } from "./components/CreateRoom";
import { JoinRoom } from "./components/JoinRoom";
import { IdentitySetup } from "./components/IdentitySetup";
import { ActiveRoom } from "./components/ActiveRoom";
import { NukeAnimation } from "./components/NukeAnimation";
import { LegalPage } from "./components/LegalPage";
import { BlogPage } from "./components/BlogPage";
import { BLOG_POSTS } from "./blog/posts";
import { Shuffle, Loader2 } from "lucide-react";
import { RoomType, RoomVisibility } from "../../shared/types";
import { wipeDatabase } from "./utils/db";
import { safeRandomUUID } from "./utils/uuid";

// Dynamic Backend URL resolution (development vs production Pages deployment)
const BACKEND_URL =
  import.meta.env.VITE_BACKEND_URL ||
  (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1"
    ? "http://localhost:8787"
    : "https://nuke-chat-backend.ansh-goyalchd.workers.dev");

type AppScreen = "HOME" | "CREATE" | "JOIN" | "IDENTITY" | "ACTIVE_CHAT" | "MATCHMAKING" | "NUKED" | "EXPIRED";

export default function App() {
  const [screen, setScreen] = useState<AppScreen>("HOME");
  const [sessionId, setSessionId] = useState("");
  const [activeRoomCode, setActiveRoomCode] = useState<string | null>(null);

  const clearActiveSessionStorage = () => {
    localStorage.removeItem("nukechat_active_room_code");
    localStorage.removeItem("nukechat_active_room_expires_at");
    localStorage.removeItem("nukechat_active_room_saved_at");
    setActiveRoomCode(null);
  };
  
  // Room parameters
  const [roomCode, setRoomCode] = useState("");
  const [roomType, setRoomType] = useState<RoomType>("timed");
  const [expiresAt, setExpiresAt] = useState("");
  const [salt, setSalt] = useState("");
  const [hostId, setHostId] = useState<string>("");
  const [isActionPending, setIsActionPending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Identity parameters (cached in localStorage for persistent alias)
  const [identityName, setIdentityName] = useState(() => {
    try {
      return localStorage.getItem("nukechat_user_identity_name") || "";
    } catch (e) {
      return "";
    }
  });
  const [avatarUrl, setAvatarUrl] = useState(() => {
    try {
      return localStorage.getItem("nukechat_user_avatar_url") || "";
    } catch (e) {
      return "";
    }
  });

  // Matchmaking poll handle
  const [matchmakeInterval, setMatchmakeInterval] = useState<any>(null);

  // PERF-003 fix: clear matchmaking interval whenever screen changes away from MATCHMAKING,
  // preventing interval leak when the user navigates without pressing Cancel.
  useEffect(() => {
    if (screen !== "MATCHMAKING" && matchmakeInterval) {
      clearInterval(matchmakeInterval);
      setMatchmakeInterval(null);
    }
  }, [screen]);

  // Also clear on component unmount
  useEffect(() => {
    return () => {
      if (matchmakeInterval) clearInterval(matchmakeInterval);
    };
  }, [matchmakeInterval]);

  // Routing parameters (supports clean pathname /blog, /privacy etc. as well as legacy hash #/blog)
  const getNormalizedRoute = () => {
    const path = window.location.pathname.replace(/\/+$/, "");
    const hash = window.location.hash;
    if (hash.startsWith("#/")) {
      return hash;
    }
    if (path && path !== "") {
      return `#${path}`;
    }
    return hash || "";
  };

  const [currentHash, setCurrentHash] = useState(getNormalizedRoute);

  useEffect(() => {
    const handleNavigationChange = () => {
      setCurrentHash(getNormalizedRoute());
    };
    window.addEventListener("hashchange", handleNavigationChange);
    window.addEventListener("popstate", handleNavigationChange);
    return () => {
      window.removeEventListener("hashchange", handleNavigationChange);
      window.removeEventListener("popstate", handleNavigationChange);
    };
  }, []);

  const handleNavigateHome = () => {
    if (window.location.hash) {
      window.location.hash = "";
    }
    if (window.location.pathname !== "/") {
      window.history.pushState(null, "", "/");
    }
    setCurrentHash("");
  };

  // 1. Initial configuration on application startup
  useEffect(() => {
    // Ensure identity is present and cached
    let cachedName = "";
    try {
      cachedName = localStorage.getItem("nukechat_user_identity_name") || "";
    } catch (e) {}

    if (!cachedName || !cachedName.trim()) {
      const newName = generateIdentity();
      const newAvatar = generateAvatar(newName);
      setIdentityName(newName);
      setAvatarUrl(newAvatar);
      try {
        localStorage.setItem("nukechat_user_identity_name", newName);
        localStorage.setItem("nukechat_user_avatar_url", newAvatar);
      } catch (e) {}
    } else {
      setIdentityName(cachedName);
      let cachedAvatar = "";
      try {
        cachedAvatar = localStorage.getItem("nukechat_user_avatar_url") || "";
      } catch (e) {}
      if (!cachedAvatar) {
        cachedAvatar = generateAvatar(cachedName);
        try {
          localStorage.setItem("nukechat_user_avatar_url", cachedAvatar);
        } catch (e) {}
      }
      setAvatarUrl(cachedAvatar);
    }

    // Session ID setup (persistent across browser tabs using sessionStorage)
    let sId = sessionStorage.getItem("nukechat_session_id");
    if (!sId) {
      sId = safeRandomUUID();
      sessionStorage.setItem("nukechat_session_id", sId);
    }
    setSessionId(sId);

    // One Room Rule verification with automatic expiration & server liveness check
    const activeCode = localStorage.getItem("nukechat_active_room_code");
    const storedExpiresAt = localStorage.getItem("nukechat_active_room_expires_at");
    const storedSavedAt = localStorage.getItem("nukechat_active_room_saved_at");

    if (activeCode) {
      const now = Date.now();
      const isExpiredByTimestamp = storedExpiresAt && new Date(storedExpiresAt).getTime() <= now;
      const isExpiredByMaxAge = storedSavedAt && now - Number(storedSavedAt) > 2 * 60 * 60 * 1000;

      if (isExpiredByTimestamp || isExpiredByMaxAge) {
        clearActiveSessionStorage();
      } else {
        // Query server to verify if the room is truly active
        fetch(`${BACKEND_URL}/api/room/join`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ roomCode: activeCode }),
        })
          .then((res) => res.json())
          .then((data) => {
            if (data.success) {
              setActiveRoomCode(activeCode);
              if (data.expiresAt) {
                localStorage.setItem("nukechat_active_room_expires_at", data.expiresAt);
              }
            } else {
              clearActiveSessionStorage();
            }
          })
          .catch(() => {
            setActiveRoomCode(activeCode);
          });
      }
    }
  }, []);

  // 1.2 Direct Join URL Listener (Supports ?join=CODE, #/join/CODE, and /join/CODE)
  useEffect(() => {
    if (!sessionId) return;

    let codeToJoin: string | null = null;

    let hostKeyParam: string | null = null;

    // 1. Check Hash: #/join/ABC-123 or #/join/ABC-123?hostKey=XYZ
    if (currentHash.startsWith("#/join/")) {
      const parts = currentHash.replace("#/join/", "").split("?");
      codeToJoin = parts[0].trim().toUpperCase();
      if (parts[1]) {
        const hashParams = new URLSearchParams(parts[1]);
        hostKeyParam = hashParams.get("hostKey");
      }
    }

    // 2. Check Query param: ?join=ABC-123 (Preferred for messaging apps like WhatsApp/Telegram)
    if (!codeToJoin && typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const queryParam = params.get("join");
      if (queryParam) {
        codeToJoin = queryParam.trim().toUpperCase();
      }
      if (!hostKeyParam) {
        hostKeyParam = params.get("hostKey");
      }
    }

    // 3. Check Path: /join/ABC-123
    if (!codeToJoin && typeof window !== "undefined") {
      const path = window.location.pathname;
      if (path.startsWith("/join/")) {
        codeToJoin = path.replace("/join/", "").split("/")[0].trim().toUpperCase();
      }
    }

    if (codeToJoin) {
      if (hostKeyParam) {
        try {
          sessionStorage.setItem(`nukechat_is_creator_${codeToJoin}`, "true");
          localStorage.setItem(`nukechat_host_key_${codeToJoin}`, hostKeyParam);
        } catch (e) {}
      }
      handleJoinRoom(codeToJoin);
      // Clean URL address bar without reloading
      try {
        window.history.replaceState(null, "", window.location.pathname);
      } catch (e) {}
    }
  }, [sessionId, currentHash]);

  // 1.5 Dynamic SEO Page Title and Meta Description Updates
  useEffect(() => {
    let title = "Nuke Chat | Free Anonymous Chat Rooms & Temporary Ephemeral Messenger";
    let description = "Nuke Chat is a secure, anonymous, accountless, and temporary web chat. Create end-to-end encrypted rooms or P2P mesh chats. Nuke the history anytime.";

    if (currentHash === "#/privacy") {
      title = "Privacy Policy | Nuke Chat";
      description = "Read Nuke Chat's zero-knowledge privacy policy. We do not collect, request, or store any personal data, IP addresses, or message logs.";
    } else if (currentHash === "#/terms") {
      title = "Terms of Service | Nuke Chat";
      description = "Read Nuke Chat's terms of service. Ephemeral, self-destructing rooms with client-side encryption and zero database retention.";
    } else if (currentHash === "#/blog") {
      title = "Blog & Resources | Nuke Chat";
      description = "Nuke Chat Technical Blog. Privacy guidelines, developer walkthroughs, and in-depth articles on P2P cryptography and serverless technology.";
    } else if (currentHash.startsWith("#/blog/")) {
      const postSlug = currentHash.replace("#/blog/", "");
      const post = BLOG_POSTS.find((p) => p.slug === postSlug);
      if (post) {
        title = `${post.title} | Nuke Chat Blog`;
        description = post.description;
      }
    } else {
      switch (screen) {
        case "CREATE":
          title = "Create Temporary Chat Room | Nuke Chat";
          description = "Configure and launch a temporary, secure, anonymous chat room. Choose timed server-side encryption or WebRTC peer-to-peer mesh.";
          break;
        case "JOIN":
          title = "Join Anonymous Chat Room | Nuke Chat";
          description = "Enter a room code to join an anonymous, end-to-end encrypted or direct peer-to-peer temporary chat room.";
          break;
        case "IDENTITY":
          title = "Set Chat Identity | Nuke Chat";
          description = "Configure your temporary adjective-animal identity and avatar before entering the chat room.";
          break;
        case "ACTIVE_CHAT":
          title = `Active Secure Chat (${roomCode || "Session"}) | Nuke Chat`;
          description = "You are in an active, encrypted, temporary chat session. Disappears permanently when empty, expired, or nuked.";
          break;
        case "MATCHMAKING":
          title = "Searching for Open Room | Nuke Chat";
          description = "Finding an open room for random matchmaking. Please hold on...";
          break;
        case "NUKED":
          title = "Chat Nuked & Destroyed | Nuke Chat";
          description = "This room has been completely nuked. All messages and database records have been permanently wiped.";
          break;
        case "EXPIRED":
          title = "Chat Expired | Nuke Chat";
          description = "This chat room has expired and disappeared naturally. The server database and client cache have been cleared.";
          break;
        case "HOME":
        default:
          title = "Nuke Chat | Free Anonymous Chat Rooms & Temporary Ephemeral Messenger";
          description = "Nuke Chat is a secure, anonymous, accountless, and temporary web chat. Create end-to-end encrypted rooms or P2P mesh chats. Nuke the history anytime.";
          break;
      }
    }

    document.title = title;
    
    // Update Meta Description
    let metaDesc = document.querySelector('meta[name="description"]');
    if (!metaDesc) {
      metaDesc = document.createElement('meta');
      metaDesc.setAttribute('name', 'description');
      document.head.appendChild(metaDesc);
    }
    metaDesc.setAttribute('content', description);

    // Update OpenGraph Title
    let ogTitle = document.querySelector('meta[property="og:title"]');
    if (ogTitle) ogTitle.setAttribute('content', title);
    
    // Update OpenGraph Description
    let ogDesc = document.querySelector('meta[property="og:description"]');
    if (ogDesc) ogDesc.setAttribute('content', description);

    // Update Twitter Title
    let twTitle = document.querySelector('meta[name="twitter:title"]');
    if (twTitle) twTitle.setAttribute('content', title);

    // Update Twitter Description
    let twDesc = document.querySelector('meta[name="twitter:description"]');
    if (twDesc) twDesc.setAttribute('content', description);
  }, [screen, currentHash, roomCode]);

  // 2. Generate new identity or update cached alias
  const handleGenerateIdentity = () => {
    const name = generateIdentity();
    const avatar = generateAvatar(name);
    setIdentityName(name);
    setAvatarUrl(avatar);
    try {
      localStorage.setItem("nukechat_user_identity_name", name);
      localStorage.setItem("nukechat_user_avatar_url", avatar);
    } catch (e) {}
  };

  const handleUpdateIdentityName = (newName: string) => {
    const sanitized = newName.slice(0, 30);
    setIdentityName(sanitized);
    const updatedAvatar = generateAvatar(sanitized.trim() || "Anonymous");
    setAvatarUrl(updatedAvatar);
    try {
      localStorage.setItem("nukechat_user_identity_name", sanitized);
      localStorage.setItem("nukechat_user_avatar_url", updatedAvatar);
    } catch (e) {}
  };

  // 3. API Call: Create Room
  const handleCreateRoom = async (params: { type: RoomType; visibility: RoomVisibility; expiresInMinutes: number }) => {
    setIsActionPending(true);
    setErrorMessage(null);

    try {
      const res = await fetch(`${BACKEND_URL}/api/room/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(2500),
      });

      const data = await res.json();
      if (res.status === 200 && data.success) {
        setRoomCode(data.roomCode);
        setRoomType(params.type);
        setExpiresAt(data.expiresAt);
        setSalt(data.salt);
        if (data.salt) {
          localStorage.setItem(`nukechat_salt_${data.roomCode}`, data.salt);
        }
        setHostId(sessionId);

        if (data.hostKey) {
          localStorage.setItem(`nukechat_host_key_${data.roomCode}`, data.hostKey);
          try {
            sessionStorage.setItem(`nukechat_is_creator_${data.roomCode}`, "true");
          } catch (e) {}
        }

        // Reuse cached identity or generate if empty
        if (!identityName || !identityName.trim()) {
          handleGenerateIdentity();
        }
        setScreen("IDENTITY");
      } else {
        if (params.type === "meet") {
          // Cloud failed or offline: seamless offline meet creation
          console.log("[App] Cloud create returned non-200 for meet, triggering offline fallback.");
          // BUG-008 fix: use crypto-random bytes for offline room codes
          const offlineBytes = crypto.getRandomValues(new Uint8Array(4));
          const offlineNum = 100000 + (((offlineBytes[0] << 16) | (offlineBytes[1] << 8) | offlineBytes[2]) % 900000);
          const offlineCode = offlineNum.toString();
          const offlineHostKey = safeRandomUUID();
          setRoomCode(offlineCode);
          setRoomType("meet");
          setExpiresAt(new Date(Date.now() + 2 * 3600 * 1000).toISOString());
          setSalt("offline-salt");
          setHostId(sessionId);
          localStorage.setItem(`nukechat_host_key_${offlineCode}`, offlineHostKey);
          localStorage.setItem(`nukechat_offline_meet_${offlineCode}`, "true");
          try {
            sessionStorage.setItem(`nukechat_is_creator_${offlineCode}`, "true");
          } catch (e) {}
          if (!identityName || !identityName.trim()) {
            handleGenerateIdentity();
          }
          setScreen("IDENTITY");
          return;
        }
        setErrorMessage(data.error || "Failed to create room. Please try again.");
      }
    } catch (err) {
      // 100% Offline fallback for Local Meet:
      if (params.type === "meet") {
        console.log("[App] Offline meet creation triggered without internet.");
        // BUG-008 fix: crypto-random offline code
        const offlineBytes = crypto.getRandomValues(new Uint8Array(4));
        const offlineNum = 100000 + (((offlineBytes[0] << 16) | (offlineBytes[1] << 8) | offlineBytes[2]) % 900000);
        const offlineCode = offlineNum.toString();
        const offlineHostKey = safeRandomUUID();
        setRoomCode(offlineCode);
        setRoomType("meet");
        setExpiresAt(new Date(Date.now() + 2 * 3600 * 1000).toISOString());
        setSalt("offline-salt");
        setHostId(sessionId);
        localStorage.setItem(`nukechat_host_key_${offlineCode}`, offlineHostKey);
        localStorage.setItem(`nukechat_offline_meet_${offlineCode}`, "true");
        try {
          sessionStorage.setItem(`nukechat_is_creator_${offlineCode}`, "true");
        } catch (e) {}
        if (!identityName || !identityName.trim()) {
          handleGenerateIdentity();
        }
        setScreen("IDENTITY");
        return;
      }
      setErrorMessage("Network error connecting to Nuke Chat server.");
    } finally {
      setIsActionPending(false);
    }
  };

  // State for offline join button candidate (shown after user clicks join)
  const [offlineCandidateCode, setOfflineCandidateCode] = useState<string | null>(null);

  // Direct Join Offline Room helper (0 KB internet / local Wi-Fi)
  const handleJoinOfflineRoom = (code: string) => {
    const cleanCode = code.trim().replace(/\D/g, "");
    if (!cleanCode) return;
    setErrorMessage(null);
    setOfflineCandidateCode(null);
    console.log("[App] Joining offline classroom directly for code:", cleanCode);
    setRoomCode(cleanCode);
    setRoomType("meet");
    setExpiresAt(new Date(Date.now() + 2 * 3600 * 1000).toISOString());
    setSalt("offline-salt");
    localStorage.setItem(`nukechat_offline_meet_${cleanCode}`, "true");
    const isExplicitCreator =
      typeof sessionStorage !== "undefined" &&
      sessionStorage.getItem(`nukechat_is_creator_${cleanCode}`) === "true";
    const storedHostKey = isExplicitCreator
      ? (typeof localStorage !== "undefined" && localStorage.getItem(`nukechat_host_key_${cleanCode}`)) || ""
      : "";
    if (storedHostKey) {
      setHostId(sessionId);
    } else {
      setHostId("");
    }
    if (!identityName || !identityName.trim()) {
      handleGenerateIdentity();
    }
    setScreen("IDENTITY");
  };

  // 4. API Call: Join Room (Eligibility Check)
  const handleJoinRoom = async (code: string) => {
    setIsActionPending(true);
    setErrorMessage(null);
    setOfflineCandidateCode(null);

    // Accept new 8-char alphanumeric codes AND legacy 6-digit numeric codes
    const stripped = code.trim().toUpperCase();
    const isAlphanumeric8 = /^[A-Z0-9]{8}$/.test(stripped);
    const numericOnly = stripped.replace(/\D/g, "");
    const isNumeric6 = numericOnly.length === 6;
    const cleanCode = isAlphanumeric8 ? stripped : (isNumeric6 ? numericOnly : "");

    if (!cleanCode) {
      setErrorMessage("Please enter a valid room code (6-digit or 8-character).");
      setIsActionPending(false);
      return;
    }

    const isExplicitCreator =
      typeof sessionStorage !== "undefined" &&
      sessionStorage.getItem(`nukechat_is_creator_${cleanCode}`) === "true";
    const storedHostKey = isExplicitCreator
      ? (typeof localStorage !== "undefined" && localStorage.getItem(`nukechat_host_key_${cleanCode}`)) || ""
      : "";

    // 1. Check whether user is already offline
    const isOnline = typeof navigator !== "undefined" ? navigator.onLine : true;
    if (!isOnline) {
      console.log("[App] User is currently offline. Presenting offline join option for code:", cleanCode);
      setIsActionPending(false);
      setErrorMessage("You are offline (no internet). Connect to this room directly over local Wi-Fi:");
      setOfflineCandidateCode(cleanCode);
      return;
    }

    // 2. User is online: check whether room exists online
    try {
      const res = await fetch(`${BACKEND_URL}/api/room/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roomCode: cleanCode,
          hostKey: storedHostKey || undefined,
        }),
        signal: AbortSignal.timeout(2500),
      });

      const data = await res.json().catch(() => ({}));
      if (res.status === 200 && data.success) {
        // Room exists online! Join normally
        setRoomCode(data.roomCode);
        setRoomType(data.type);
        setExpiresAt(data.expiresAt);
        const resolvedSalt = data.salt || localStorage.getItem(`nukechat_salt_${data.roomCode}`) || "";
        setSalt(resolvedSalt);
        if (data.salt) {
          localStorage.setItem(`nukechat_salt_${data.roomCode}`, data.salt);
        }

        if (storedHostKey) {
          setHostId(sessionId);
        } else if (data.hostId) {
          setHostId(data.hostId);
        } else {
          setHostId("");
        }

        // Reuse cached identity or generate if empty
        if (!identityName || !identityName.trim()) {
          handleGenerateIdentity();
        }
        setScreen("IDENTITY");
      } else {
        // Room does not exist online!
        console.log("[App] Room does not exist online on server. Presenting offline join option for code:", cleanCode);
        setErrorMessage("Room not found online. If this room is hosted on your local Wi-Fi, join offline:");
        setOfflineCandidateCode(cleanCode);
        if (cleanCode === activeRoomCode) {
          clearActiveSessionStorage();
        }
      }
    } catch (err) {
      // Cloud server unreachable or offline Wi-Fi without WAN
      console.log("[App] Server unreachable (likely offline Wi-Fi). Presenting offline join option for code:", cleanCode);
      setErrorMessage("Cannot reach cloud server. If this room is hosted on your local Wi-Fi, join offline:");
      setOfflineCandidateCode(cleanCode);
    } finally {
      setIsActionPending(false);
    }
  };

  // 5. Random Matchmaking Coordinator
  const handleStartMatchmaking = () => {
    setScreen("MATCHMAKING");
    setErrorMessage(null);

    const poll = async () => {
      try {
        const res = await fetch(`${BACKEND_URL}/api/matchmake`, {
          headers: { "X-Session-ID": sessionId },
        });

        if (res.status === 200) {
          const data = await res.json();
          if (data.success) {
            clearInterval(pollInterval);
            setRoomCode(data.roomCode);
            setRoomType("timed");
            setExpiresAt(data.expiresAt);
            setSalt(data.salt);

            // Reuse cached identity or generate if empty
            if (!identityName || !identityName.trim()) {
              handleGenerateIdentity();
            }
            setScreen("IDENTITY");
          }
        }
      } catch (e) {
        // Retry silently
      }
    };

    poll(); // Run instantly
    const pollInterval = setInterval(poll, 3000);
    setMatchmakeInterval(pollInterval);
  };

  const handleCancelMatchmaking = () => {
    if (matchmakeInterval) {
      clearInterval(matchmakeInterval);
      setMatchmakeInterval(null);
    }
    setScreen("HOME");
  };

  // 6. Enter Active Chat Room
  const handleEnterChat = () => {
    localStorage.setItem("nukechat_active_room_code", roomCode);
    localStorage.setItem("nukechat_active_room_saved_at", Date.now().toString());
    if (expiresAt) {
      localStorage.setItem("nukechat_active_room_expires_at", expiresAt);
    }
    const storedHostKey = localStorage.getItem(`nukechat_host_key_${roomCode}`);
    if (storedHostKey) {
      setHostId(sessionId);
    }
    setActiveRoomCode(roomCode);
    setScreen("ACTIVE_CHAT");
  };

  // 7. Rejoin active session from local storage
  const handleRejoinSession = async () => {
    if (!activeRoomCode) return;
    await handleJoinRoom(activeRoomCode);
  };

  // 8. Leave and wipe active room details
  const handleLeaveRoom = () => {
    clearActiveSessionStorage();
    wipeDatabase().catch(() => {});
    setScreen("HOME");
  };

  // 9. Nuke Event
  const handleNukeTriggered = () => {
    setScreen("NUKED");
    clearActiveSessionStorage();
    wipeDatabase().catch(() => {});
  };

  // 10. Natural Expiry Event
  const handleRoomExpired = () => {
    setScreen("EXPIRED");
    clearActiveSessionStorage();
    wipeDatabase().catch(() => {});
  };

  return (
    <div className="min-h-[100dvh] bg-background text-primaryText flex flex-col font-sans">
      {currentHash === "#/privacy" || currentHash === "#/terms" ? (
        <main className="flex-grow flex flex-col">
          <LegalPage
            type={currentHash === "#/privacy" ? "privacy" : "terms"}
            onBack={handleNavigateHome}
          />
        </main>
      ) : currentHash.startsWith("#/blog") ? (
        <main className="flex-grow flex flex-col">
          <BlogPage
            currentHash={currentHash}
            onBack={handleNavigateHome}
          />
        </main>
      ) : (
        <main className="flex-grow flex flex-col justify-center">
          {/* 1. HOME SCREEN */}
          {screen === "HOME" && (
            <Home
              onCreateClick={() => {
                setErrorMessage(null);
                setOfflineCandidateCode(null);
                setScreen("CREATE");
              }}
              onRandomClick={handleStartMatchmaking}
              onJoinSubmit={handleJoinRoom}
              onJoinOfflineSubmit={handleJoinOfflineRoom}
              offlineCandidateCode={offlineCandidateCode}
              activeRoomCode={activeRoomCode}
              onRejoinClick={handleRejoinSession}
              onLeaveSessionClick={handleLeaveRoom}
              isJoining={isActionPending}
              errorMessage={errorMessage}
            />
          )}

          {/* 2. CREATE SCREEN */}
          {screen === "CREATE" && (
            <CreateRoom
              onBackClick={() => {
                setErrorMessage(null);
                setOfflineCandidateCode(null);
                setScreen("HOME");
              }}
              onCreateRoom={handleCreateRoom}
              isCreating={isActionPending}
            />
          )}

          {/* 3. JOIN SCREEN */}
          {screen === "JOIN" && (
            <JoinRoom
              onBackClick={() => {
                setErrorMessage(null);
                setOfflineCandidateCode(null);
                setScreen("HOME");
              }}
              onJoinRoom={handleJoinRoom}
              onJoinOfflineSubmit={handleJoinOfflineRoom}
              offlineCandidateCode={offlineCandidateCode}
              onRandomClick={handleStartMatchmaking}
              isJoining={isActionPending}
              errorMessage={errorMessage}
            />
          )}

          {/* 4. MATCHMAKING WAITING SCREEN */}
          {screen === "MATCHMAKING" && (
            <div className="max-w-md mx-auto px-4 py-24 flex flex-col items-center justify-center text-center">
              <div className="w-16 h-16 bg-brand-blue/30 rounded-2xl flex items-center justify-center text-sky-600 mb-6 animate-spin">
                <Shuffle className="w-8 h-8" />
              </div>
              <h2 className="text-2xl font-bold mb-2">Searching for Open Room</h2>
              <p className="text-xs text-secondaryText mb-8 max-w-xs leading-relaxed">
                Finding someone to match with you. Please hold on...
              </p>
              <button
                onClick={handleCancelMatchmaking}
                className="px-6 py-2.5 border border-[#E4E2DD] hover:bg-black/5 font-semibold text-xs tracking-wider uppercase rounded-full transition-all"
              >
                Cancel
              </button>
            </div>
          )}

          {/* 5. IDENTITY PREVIEW SCREEN */}
          {screen === "IDENTITY" && (
            <IdentitySetup
              onBackClick={() => setScreen("HOME")}
              identityName={identityName}
              avatarUrl={avatarUrl}
              onNameChange={handleUpdateIdentityName}
              onRegenerate={handleGenerateIdentity}
              onConfirm={handleEnterChat}
              roomCode={roomCode}
              roomType={roomType}
              isConnecting={isActionPending}
            />
          )}

          {/* 6. CHAT WINDOW WRAPPER */}
          {screen === "ACTIVE_CHAT" && (
            <ActiveRoom
              roomCode={roomCode}
              roomType={roomType}
              sessionId={sessionId}
              identityName={identityName}
              avatarUrl={avatarUrl}
              salt={salt}
              expiresAt={expiresAt}
              hostId={hostId}
              onGoHome={handleLeaveRoom}
              onRoomNuked={handleNukeTriggered}
              onRoomExpired={handleRoomExpired}
              backendUrl={BACKEND_URL}
            />
          )}

          {/* 7. NUKED SCREEN */}
          {screen === "NUKED" && (
            <NukeAnimation onComplete={() => {}} onGoHome={() => setScreen("HOME")} />
          )}

          {/* 8. NATURAL EXPIRY SCREEN */}
          {screen === "EXPIRED" && (
            <div className="fixed inset-0 bg-background flex items-center justify-center p-6 text-center select-none">
              <div className="max-w-md w-full bg-surface border border-[#E4E2DD] p-8 rounded-3xl shadow-sm flex flex-col items-center">
                <div className="w-20 h-20 bg-brand-blue/20 rounded-full flex items-center justify-center mb-6">
                  <span className="text-4xl">⏰</span>
                </div>
                <h1 className="text-2xl font-bold mb-3 tracking-tight">TIME'S UP</h1>
                <p className="text-secondaryText mb-8 leading-relaxed text-sm">
                  This chat room has expired and disappeared naturally. The server database and client cache have been cleared.
                </p>
                <button
                  onClick={() => setScreen("HOME")}
                  className="px-6 py-3 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-full shadow-sm transition-all duration-200"
                >
                  Go Home
                </button>
              </div>
            </div>
          )}
        </main>
      )}
    </div>
  );
}
