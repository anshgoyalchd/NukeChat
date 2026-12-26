import React, { useState, useEffect, useRef } from "react";
import { normalizeRoomCode } from "../../shared/room-code";
import { generateIdentity, generateAvatar } from "../../shared/identities";
import { Home } from "./components/Home";
import { CreateRoom } from "./components/CreateRoom";
import { JoinRoom } from "./components/JoinRoom";
import { IdentitySetup } from "./components/IdentitySetup";
import { LegalPage } from "./components/LegalPage";
import { BlogPage } from "./components/BlogPage";
import { BLOG_POSTS } from "./blog/posts";
import { Shuffle, Loader2 } from "lucide-react";
import { RoomType, RoomVisibility } from "../../shared/types";
import { wipeDatabase } from "./utils/db";
import { safeRandomUUID } from "./utils/uuid";

// The production service worker precaches these chunks for offline rooms.
const ActiveRoom = React.lazy(() => import("./components/ActiveRoom").then(m => ({ default: m.ActiveRoom })));
const NukeAnimation = React.lazy(() => import("./components/NukeAnimation").then(m => ({ default: m.NukeAnimation })));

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
  const [storageBlocked, setStorageBlocked] = useState(false);
  const [cleanupFailed, setCleanupFailed] = useState(false);
  const clearCachedFiles = () => {
    wipeDatabase().then(() => setCleanupFailed(false), () => setCleanupFailed(true));
  };

  const clearRoomCredentials = (code: string) => {
    localStorage.removeItem(`nukechat_host_key_${code}`);
    localStorage.removeItem(`nukechat_offline_meet_${code}`);
    localStorage.removeItem(`nukechat_salt_${code}`);
    sessionStorage.removeItem(`nukechat_is_creator_${code}`);
  };

  const clearActiveSessionStorage = () => {
    const current = localStorage.getItem("nukechat_active_room_code");
    if (current && roomCode && current !== roomCode && activeRoomCode !== current) {
      setActiveRoomCode(current);
      return;
    }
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

  // One outstanding search at most. Aborting also invalidates a late response.
  const search = useRef<AbortController | null>(null);
  useEffect(() => () => search.current?.abort(), []);

  // Other tabs may enter or end a room while this tab is still on a form.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== "nukechat_active_room_code" && event.key !== null) return;
      const active = localStorage.getItem("nukechat_active_room_code");
      setActiveRoomCode(active);
      if ((screen === "ACTIVE_CHAT" && active !== roomCode) ||
          (active && active !== roomCode && ["IDENTITY", "CREATE", "MATCHMAKING"].includes(screen))) {
        search.current?.abort();
        setScreen("HOME");
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [screen, roomCode]);

  const roomLocked = (candidate?: string) => {
    const active = localStorage.getItem("nukechat_active_room_code");
    if (!active || active === candidate) return false;
    setActiveRoomCode(active);
    setErrorMessage("Exit your current room before joining another.");
    setScreen("HOME");
    return true;
  };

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
    // Room ownership and rejoin depend on both browser storage areas. Keep
    // public articles and legal pages available even when access is disabled.
    try {
      for (const storage of [localStorage, sessionStorage]) {
        const probe = "nukechat_probe_" + safeRandomUUID();
        storage.setItem(probe, "1");
        storage.removeItem(probe);
      }
    } catch {
      setStorageBlocked(true);
      return;
    }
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

    // Keep the same session across refreshes in this tab.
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
        clearRoomCredentials(activeCode);
        clearActiveSessionStorage();
        clearCachedFiles();
      } else {
        // Lock immediately. Only a definitive 404 can invalidate a saved room.
        setActiveRoomCode(activeCode);
        if (localStorage.getItem(`nukechat_offline_meet_${activeCode}`) === "true") return;
        const controller = new AbortController();
        fetch(`${BACKEND_URL}/api/room/join`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Session-ID": sId },
          body: JSON.stringify({ roomCode: activeCode }), signal: controller.signal,
        }).then(async res => {
          const data = await res.json();
          if (controller.signal.aborted || localStorage.getItem("nukechat_active_room_code") !== activeCode ||
              localStorage.getItem("nukechat_active_room_saved_at") !== storedSavedAt) return;
          if (res.status === 404) {
            clearRoomCredentials(activeCode);
            clearActiveSessionStorage();
            clearCachedFiles();
          } else if (res.ok && data.success && data.expiresAt) {
            localStorage.setItem("nukechat_active_room_expires_at", data.expiresAt);
          }
        }).catch(() => { /* Keep rejoin available during transient failures. */ });
        return () => controller.abort();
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
      window.history.replaceState(null, "", "/");
      setCurrentHash("");
      const canonical = normalizeRoomCode(codeToJoin);
      if (!canonical) {
        setErrorMessage("Invalid room code.");
        return;
      }
      if (screen === "ACTIVE_CHAT" || roomLocked(canonical)) return;
      search.current?.abort();
      codeToJoin = canonical;
      if (hostKeyParam) {
        try {
          sessionStorage.setItem(`nukechat_is_creator_${codeToJoin}`, "true");
          localStorage.setItem(`nukechat_host_key_${codeToJoin}`, hostKeyParam);
        } catch (e) {}
      }
      handleJoinRoom(codeToJoin);
    }
  }, [sessionId, currentHash]);

  // 1.5 Dynamic SEO Page Title and Meta Description Updates
  useEffect(() => {
    let title = "Nuke Chat | Free Anonymous Chat Rooms & Temporary Ephemeral Messenger";
    let description = "Nuke Chat is a secure, anonymous, accountless, and temporary web chat. Create client-encrypted rooms or P2P mesh chats. Nuke the history anytime.";

    if (currentHash === "#/privacy") {
      title = "Privacy Policy | Nuke Chat";
      description = "Learn how Nuke Chat processes connection data, messages and temporary files.";
    } else if (currentHash === "#/terms") {
      title = "Terms of Service | Nuke Chat";
      description = "Read Nuke Chat's terms for temporary rooms, browser-side encryption and responsible use.";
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
          description = "Configure and launch a temporary, secure, anonymous chat room. Choose timed client-side encryption or WebRTC peer-to-peer mesh.";
          break;
        case "JOIN":
          title = "Join Anonymous Chat Room | Nuke Chat";
          description = "Enter a room code to join an anonymous, client-encrypted or direct peer-to-peer temporary chat room.";
          break;
        case "IDENTITY":
          title = "Set Chat Identity | Nuke Chat";
          description = "Configure your temporary adjective-animal identity and avatar before entering the chat room.";
          break;
        case "ACTIVE_CHAT":
          title = "Active Chat | Nuke Chat";
          description = "You are in a temporary room. A majority vote or the room timer can end this session.";
          break;
        case "MATCHMAKING":
          title = "Searching for Open Room | Nuke Chat";
          description = "Finding an open room for random matchmaking. Please hold on...";
          break;
        case "NUKED":
          title = "Chat Nuked & Destroyed | Nuke Chat";
          description = "The vote passed and the room closed.";
          break;
        case "EXPIRED":
          title = "Chat Expired | Nuke Chat";
          description = "This room has reached its time limit.";
          break;
        case "HOME":
        default:
          title = "Nuke Chat | Free Anonymous Chat Rooms & Temporary Ephemeral Messenger";
          description = "Nuke Chat is a secure, anonymous, accountless, and temporary web chat. Create client-encrypted rooms or P2P mesh chats. Nuke the history anytime.";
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
    if (roomLocked()) return;
    setIsActionPending(true);
    setErrorMessage(null);

    try {
      const res = await fetch(`${BACKEND_URL}/api/room/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(2500),
      });

      const data = await res.json().catch(() => ({}));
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
        if (params.type === "meet" && res.status >= 500) throw new Error("Meeting service unavailable");
        setErrorMessage(data.error || "Failed to create room. Please try again.");
      }
    } catch (err) {
      if (err instanceof DOMException && ["QuotaExceededError", "SecurityError"].includes(err.name)) {
        setErrorMessage("Could not save room details. Check browser storage before creating another room.");
        return;
      }
      // Offline fallback for Local Meet:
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
    const cleanCode = normalizeRoomCode(code);
    if (!cleanCode || roomLocked(cleanCode)) return;
    setErrorMessage(null);
    setOfflineCandidateCode(null);
    console.log("[App] Joining offline classroom directly for code:", cleanCode);
    setRoomCode(cleanCode);
    setRoomType("meet");
    const savedExpiry = localStorage.getItem("nukechat_active_room_code") === cleanCode
      ? localStorage.getItem("nukechat_active_room_expires_at") : null;
    setExpiresAt(savedExpiry || new Date(Date.now() + 2 * 3600 * 1000).toISOString());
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

    const cleanCode = normalizeRoomCode(code);
    if (roomLocked(cleanCode)) {
      setIsActionPending(false);
      return;
    }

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
        headers: { "Content-Type": "application/json", "X-Session-ID": sessionId },
        body: JSON.stringify({ roomCode: cleanCode }),
        signal: AbortSignal.timeout(2500),
      });

      const data = await res.json().catch(() => ({}));
      if (res.status === 200 && data.success) {
        localStorage.removeItem(`nukechat_offline_meet_${cleanCode}`);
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
        if (res.status === 404) {
          setErrorMessage("Room not found online. If this room is hosted on your local Wi-Fi, join offline:");
          setOfflineCandidateCode(cleanCode);
          if (cleanCode === activeRoomCode && localStorage.getItem("nukechat_active_room_code") === cleanCode &&
              !localStorage.getItem(`nukechat_offline_meet_${cleanCode}`)) {
            clearRoomCredentials(cleanCode);
            clearActiveSessionStorage();
            clearCachedFiles();
          }
        } else {
          setErrorMessage(data.error || "Could not check this room. Try again shortly.");
        }
      }
    } catch (err) {
      if (err instanceof DOMException && ["QuotaExceededError", "SecurityError"].includes(err.name)) {
        setErrorMessage("Could not save room details. Check browser storage and try again.");
        return;
      }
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
    if (roomLocked()) return;
    search.current?.abort();
    const controller = new AbortController();
    search.current = controller;
    const { signal } = controller;
    setScreen("MATCHMAKING");
    setErrorMessage(null);
    setOfflineCandidateCode(null);

    let retry: ReturnType<typeof setTimeout>;
    signal.addEventListener("abort", () => clearTimeout(retry), { once: true });
    const poll = async () => {
      try {
        const res = await fetch(`${BACKEND_URL}/api/matchmake`, {
          headers: { "X-Session-ID": sessionId }, signal,
        });
        if (res.status === 200) {
          const data = await res.json();
          if (signal.aborted) return;
          if (data.success) {
            if (roomLocked(data.roomCode)) return;
            setRoomCode(data.roomCode);
            setRoomType("timed");
            setExpiresAt(data.expiresAt);
            setSalt(data.salt);
            setHostId("");
            if (!identityName.trim()) handleGenerateIdentity();
            setScreen("IDENTITY");
            return;
          }
        }
      } catch { /* Retry a transient failure, unless the search was cancelled. */ }
      if (!signal.aborted) retry = setTimeout(poll, 3000);
    };
    void poll();
  };

  const handleCancelMatchmaking = () => {
    search.current?.abort();
    setScreen("HOME");
  };

  // 6. Enter Active Chat Room
  const claimRoom = () => {
    if (!identityName.trim() || roomLocked(roomCode)) return;
    if (Date.parse(expiresAt) <= Date.now()) {
      handleRoomExpired();
      return;
    }
    if (identityName !== identityName.trim()) handleUpdateIdentityName(identityName.trim());
    // Publish the room marker last, once the rejoin metadata has been saved.
    try {
      localStorage.setItem("nukechat_active_room_saved_at", Date.now().toString());
      if (expiresAt) localStorage.setItem("nukechat_active_room_expires_at", expiresAt);
      localStorage.setItem("nukechat_active_room_code", roomCode);
    } catch (error) {
      if (!localStorage.getItem("nukechat_active_room_code")) {
        localStorage.removeItem("nukechat_active_room_saved_at");
        localStorage.removeItem("nukechat_active_room_expires_at");
      }
      throw error;
    }

    setActiveRoomCode(roomCode);
    setScreen("ACTIVE_CHAT");
  };

  const pendingEntry = useRef<AbortController | null>(null);
  useEffect(() => () => pendingEntry.current?.abort(), [screen, roomCode]);
  const handleEnterChat = async () => {
    if (pendingEntry.current) return;
    const controller = new AbortController();
    pendingEntry.current = controller;
    setIsActionPending(true);
    try {
      if (navigator.locks) {
        await navigator.locks.request("nukechat-active-room", { signal: controller.signal }, claimRoom);
      } else {
        claimRoom();
      }
    } catch {
      if (!controller.signal.aborted) {
        setErrorMessage("Could not save the room session. Check browser storage and try again.");
        setScreen("HOME");
      }
    } finally {
      pendingEntry.current = null;
      setIsActionPending(false);
    }
  };

  // 7. Rejoin active session from local storage
  const handleRejoinSession = async () => {
    if (!activeRoomCode) return;
    await handleJoinRoom(activeRoomCode);
  };

  // 8. Leave and wipe active room details
  const handleLeaveRoom = () => {
    setErrorMessage(null);
    setOfflineCandidateCode(null);
    clearActiveSessionStorage();
    clearCachedFiles();
    setScreen("HOME");
  };

  // 9. Nuke Event
  const handleNukeTriggered = () => {
    clearRoomCredentials(roomCode);
    setScreen("NUKED");
    clearActiveSessionStorage();
    clearCachedFiles();
  };

  // 10. Natural Expiry Event
  const handleRoomExpired = () => {
    clearRoomCredentials(roomCode);
    setScreen("EXPIRED");
    clearActiveSessionStorage();
    clearCachedFiles();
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
      ) : storageBlocked ? (
        <main className="max-w-md m-auto p-6 text-center">
          <h1 className="text-xl font-bold">Browser storage is unavailable</h1>
          <p role="alert" className="my-4">Allow site storage or free up space, then reload to join a room.</p>
          <button className="font-bold underline" onClick={() => window.location.reload()}>Reload</button>
        </main>
      ) : (
        <main className="flex-grow flex flex-col justify-center">
          {cleanupFailed && <p role="alert" className="text-sm text-red-700 text-center p-3">
            Could not clear cached files. Clear site data in your browser to remove them.
          </p>}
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
              errorMessage={errorMessage}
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

          <React.Suspense fallback={<p role="status" className="p-6 text-center">Loading room…</p>}>
          {/* 6. CHAT WINDOW WRAPPER */}
          {screen === "ACTIVE_CHAT" && (
            <ActiveRoom
              key={roomCode}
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
          </React.Suspense>

          {/* 8. NATURAL EXPIRY SCREEN */}
          {screen === "EXPIRED" && (
            <div className="fixed inset-0 bg-background flex items-center justify-center p-6 text-center select-none">
              <div className="max-w-md w-full bg-surface border border-[#E4E2DD] p-8 rounded-3xl shadow-sm flex flex-col items-center">
                <div className="w-20 h-20 bg-brand-blue/20 rounded-full flex items-center justify-center mb-6">
                  <span className="text-4xl">⏰</span>
                </div>
                <h1 className="text-2xl font-bold mb-3 tracking-tight">TIME'S UP</h1>
                <p className="text-secondaryText mb-8 leading-relaxed text-sm">
                  This room has reached its time limit. Create a new room to keep chatting.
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
