# Security and privacy model

Nuke Chat requires no account. Everyone joining a room should trust the service and other participants with the content they choose to share.

## What each transport carries

| Mode | Transport and storage |
|---|---|
| Timed | The browser uses Web Crypto to encrypt text with AES-256-GCM and a fresh 12-byte IV. The Worker receives ciphertext, nonce and message metadata. The room uses SQLite for temporary history and returns up to 50 recent messages on join. |
| P2P | Text and file offers normally use WebRTC DataChannels. During connection setup or disruption the signaling server can read and forward text, sender details and file metadata including checksums. File bytes travel over WebRTC. The receiver buffers metadata and file chunks in IndexedDB. |
| Meet | The presenter shares media over WebRTC. Signaling, raised hands and Q&A use the room service or a local transport. Treat questions as visible to that service. |

Timed chat derives its key in the browser using PBKDF2 with SHA-256, 100,000 iterations, the room code and a server-generated salt. The service has both inputs. Do not rely on timed chat for confidentiality from the service. The application does not bind sender identity as additional authenticated data.

New P2P offers carry a SHA-256 checksum. A successful check means the reassembled bytes match the offer. It does not authenticate the sender or establish that a file is safe. Older offers without a checksum are labeled in the receiver interface.

## Identity and admission

- The browser stores a nickname, avatar and active-room marker locally. A tab keeps a session ID across refreshes. Public participant IDs identify roster entries. These are pseudonyms.
- Keep the creator key private. Share the ordinary attendee link. The room checks the active socket generation, so an old connection cannot overwrite its replacement. Votes count once per active session.
- The application processes connection addresses for per-isolate rate limits. Multiple people can share an address. See [admission limits](docs/API.md#shared-addresses).
- The browser uses Web Locks where available for conflicting room entries. This coordinates cooperating tabs under one origin. Separate profiles and devices have independent state.

## Cleanup boundaries

Expiry or a strict majority vote ends a room and removes its live room tables. A disconnect has a 10-second reconnect interval and an empty room can remain available for another five minutes, bounded by the original deadline. Explicit exit allows later re-entry. The app tries to clear its local file stores on exit, expiry or a terminal event. A browser that closed early may keep data until it runs again. Clearing site data also removes local rejoin details.

Recipients can save or record content. Room cleanup cannot delete those copies or guarantee erasure of provider records, backups or network metadata. WebRTC may use relay infrastructure. Browser extensions and device owners may have access to locally stored content.
