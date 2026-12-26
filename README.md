# Nuke Chat

> **Talk. Share. Nuke It.**

Nuke Chat is an accountless web app for temporary conversations, file sharing and classroom presentations. It uses Cloudflare Workers, SQLite-backed Durable Objects and WebRTC. See [the privacy model](SECURITY.md) for what the service can read and store.

---

## 🚀 Key Features

* Use a generated nickname and avatar, or choose your own. This browser remembers your alias.
* **Timed Chat** supports up to 50 participants. The browser encrypts text with AES-256-GCM using inputs known to the service. The room stores temporary history for reconnects.
* **P2P Chat** supports up to 12 participants. Files up to 100 MiB travel over WebRTC. When a direct channel is unavailable, signaling can carry readable text and file offers.
* **Meet** supports up to 60 active participants including the presenter. Students on one Wi-Fi network can join the same room. Media quality depends on connectivity and presenter bandwidth.
* A strict majority of active participants can end the room. Cleanup removes the room records. Participants can keep copies they already saved.

## Local checks

With Node 24 and dependencies installed, run `npm test`, `npm run typecheck`, `npm run test:worker` and `npm run test:browser`. The Worker exercise connects one presenter and 50 students from the same address and reconnects all 51. See [testing instructions](TESTING.md) and [audit evidence](SOFTWARE_AUDIT_REPORT.md).

---

## 📖 Technical Blog & Resources

Explore detailed technical explainers about the Nuke Chat architecture, encryption, and peer-to-peer designs:

* **[How P2P WebRTC Mesh Networks Enable Serverless Secure File Sharing](https://nuke-chat.pages.dev/#/blog/p2p-webrtc-file-sharing)**: Deep dive into how browser-native WebRTC DataChannels transfer files directly between peers without intermediate cloud storage.
* **[How Client-Side AES-256-GCM Encryption Works in the Browser](https://nuke-chat.pages.dev/#/blog/client-side-aes-gcm-encryption)**: Learn how browser-native Web Crypto APIs PBKDF2 key derivation and AES-GCM are implemented client-side.
* **[Why Serverless Architecture is the Future of Privacy-First Ephemeral Apps](https://nuke-chat.pages.dev/#/blog/serverless-privacy-ephemeral-apps)**: See how Cloudflare Durable Objects manage temporary room records in SQLite.
* **[How to Share Large Files Privately Without Uploading to Cloud Servers](https://nuke-chat.pages.dev/#/blog/share-large-files-privately-no-cloud)**: Learn how browser-to-browser P2P file sharing allows you to transfer sensitive documents, photos, and videos up to 100 MiB without a cloud upload.
* **[Best Discord & Slack Alternatives That Don't Require an Account](https://nuke-chat.pages.dev/#/blog/discord-slack-alternatives-no-account)**: Compare the best free, disposable, and private alternatives to Slack and Discord that require zero sign-ups.
* [What Happens to Temporary Room Data](https://nuke-chat.pages.dev/blog/why-zero-logs-database-retention/) explains what the app stores and when it clears live room records.
* **[How to Send Encrypted Messages in the Browser](https://nuke-chat.pages.dev/#/blog/how-to-send-encrypted-messages-browser)**: A complete, step-by-step guide on how to secure your online chat sessions using browser-native encryption without downloading any apps.
* **[How Does WebRTC Peer-to-Peer File Sharing Work?](https://nuke-chat.pages.dev/#/blog/how-does-webrtc-p2p-file-sharing-work)**: Learn the mechanics of WebRTC technology and how peer-to-peer channels enable direct, serverless browser connections to transfer files safely.
* **[The Developer's Guide to WebRTC DataChannels: Direct P2P File Sharing](https://nuke-chat.pages.dev/#/blog/developers-guide-webrtc-datachannels-p2p)**: A technical deep-dive for developers on configuring RTCDataChannel, handling ICE candidates, and streaming binary chunks natively in JavaScript.
* **[How Client-Side AES-256-GCM Encryption Keeps Your Chats Private](https://nuke-chat.pages.dev/#/blog/how-client-side-aes-gcm-keeps-chats-private)**: An in-depth explanation of symmetric key encryption, Galois/Counter Mode, and the service’s role in timed message encryption.

---

## 🛠️ Technology Stack

* **Frontend**: React (TypeScript), Vite, Tailwind CSS, Framer Motion, IndexedDB
* **Backend**: Cloudflare Workers, Hono, Durable Objects (SQLite-backed storage)
* **Realtime**: WebSockets, WebRTC DataChannels
* **Security**: Web Crypto API (AES-256-GCM, SHA-256)

---

## 📂 Project Structure

```text
NukeChat/
├── backend/                  # Cloudflare Workers & Durable Objects code
├── frontend/                 # React & Vite client application
├── shared/                   # Common typescript interfaces & event types
├── README.md                 # Main overview
├── ARCHITECTURE.md           # System design & execution flows
├── SECURITY.md               # Cryptographic primitives & identity models
├── DEVELOPMENT.md            # Local setup & testing guides
├── DEPLOYMENT.md             # Production setup details (Cloudflare Pages/Workers)
├── API.md                    # HTTP API endpoint specifications
├── REALTIME.md               # WebSocket event formats
├── WEBRTC.md                 # Signaling & P2P data chunking flow
├── DATABASE.md               # SQLite table layout inside Durable Objects
├── TESTING.md                # Test suites description (Unit, Integration, E2E)
└── LIMITATIONS.md            # Honest analysis of network constraints & capacity
```

---

## 💻 Quick Start

### Prerequisites
* Node.js 24 for the full test suite
* Cloudflare Wrangler CLI (`npm i -g wrangler`)

### Local Setup

1. **Install Dependencies**
   ```bash
   # Root / shared packages
   npm install
   ```

2. **Run Backend (Cloudflare Miniflare)**
   ```bash
   cd backend
   npm run dev
   ```

3. **Run Frontend (Vite Dev Server)**
   ```bash
   cd frontend
   npm run dev
   ```

*Refer to [DEVELOPMENT.md](file:///e:/Vs Code/Projects/NukeChat/DEVELOPMENT.md) for more details.*
