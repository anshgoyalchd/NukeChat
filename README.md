# Nuke Chat

[Open Nuke Chat](https://nuke-chat.pages.dev/) to start a temporary conversation, share a file or present to a class. Anyone with the room code can request entry. No account is required.

| Room | Default seats | How it works |
| --- | ---: | --- |
| Timed | 50 | Text chat with 15, 30, 60 or 120 minute presets. Choose an open room for random matchmaking. |
| P2P | 12 | Share text and files up to 100 MiB. Keep the sender connected until the download finishes. |
| Meet | 60 | One presenter shares media. Attendees can raise hands and ask questions. The presenter counts toward the limit. |

A strict majority can close the room early. Recipients can keep saved copies. The service knows the inputs to timed message encryption and can read relayed P2P text and file offers. See [privacy and storage](SECURITY.md).

## Run locally

Install Node.js 24 and npm. From the repository root, install the locked dependencies and start the local Worker.

```sh
npm ci
npm run dev --workspace backend
```

In another terminal, run `npm run dev --workspace frontend` and open [localhost:5173](http://localhost:5173). The React app uses the local Worker on port 8787. To override it, copy [frontend/.env.example](frontend/.env.example) to `frontend/.env.local` and set `VITE_BACKEND_URL`. Check existing environment overrides before testing. For optional TURN credentials, see [deployment](docs/DEPLOYMENT.md).

For a LAN meeting, run `npm run build` then `npm run offline:start` on a trusted network. The Node daemon listens on all interfaces on port 8080. Camera and microphone access may require HTTPS. See [LAN setup](docs/DEPLOYMENT.md#lan-meet).

## Check a change

```sh
npm run check:docs
npm run typecheck
npm test
npm run test:worker
npm run test:browser
npm run build
```

The browser suite needs Chrome. The Worker test joins a presenter and 50 students from one address. See [testing](docs/TESTING.md) for setup, coverage and the optional large-file run.

## Find your way around

- [Architecture](docs/ARCHITECTURE.md) maps the React clients, Worker, SQLite storage and LAN host.
- [API](docs/API.md) covers HTTP routes, WebSocket events and rate limits.
- [Deployment and rollback](docs/DEPLOYMENT.md) explains the two Wrangler releases. GitHub pushes do not publish the site.
- [Project conventions](AGENTS.md) cover code, tests and documentation.
- [Original requirements](docs/PRD.md) and the [audit record](docs/SOFTWARE_AUDIT_REPORT.md) preserve design intent and past test evidence.
