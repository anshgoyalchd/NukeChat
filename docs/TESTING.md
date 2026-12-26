# Local regression checks

Use Node 24, run `npm ci` at the root and install Chrome. The tests use synthetic rooms and temporary storage. Run these from the repository root.

| Command | What it runs |
|---|---|
| `npm test` | Vitest backend and frontend suites followed by Node tests for the LAN daemon, service worker, Pages binding and simulator. SQLite tests use Node's built-in SQLite module. |
| `npm run typecheck` | TypeScript checks for the Worker, main web app and standalone Meet client. |
| `npm run test:worker` | Disposable Miniflare Worker on loopback. One presenter and 50 students join a Meet through HTTP and WebSocket, then reconnect together, exchange messages and vote. No existing server required. |
| `npm run test:browser` | Puppeteer with isolated Chrome contexts, synthetic camera, loopback Worker and in-memory Vite build on port 4173. Set `CHROME_PATH` if Chrome is outside the default Windows location. |
| `npm run test:browser -- P2P --large` | Includes a 100 MiB transfer. Allow extra memory, temporary storage and time for the browser to assemble and compare the bytes. |

The classroom test checks signaling and room state. It does not stream 50 camera feeds. The standalone simulator commands expect an existing server and are separate from the isolated Worker test.

To include the 100 MiB transfer in a complete Chrome run, use `npm run test:browser -- . --large`. The transfer test reports progress and fails after 45 seconds without a percentage change or six minutes total. It compares all 104,857,600 bytes after the receiver reports a checksum match.

For recorded results, limitations and regression references see [the audit report](SOFTWARE_AUDIT_REPORT.md).

## Adding coverage

Keep TypeScript tests beside their module as `*.test.ts`. Use Vitest with a disposable Node SQLite database for schema and lifecycle tests. Keep Node fixtures as `*.test.cjs` beside the daemon or scripts and include new suites in the root test command. Exercise the public Worker and browser flows when the transport or UI changes. Use synthetic state, controlled clocks and loopback hosts. Assert observable results and add a failing regression before fixing a defect.

The Worker and browser fixtures do not establish production throughput, physical camera support, router isolation or TURN availability. Test real devices separately. Run `npm run check:docs` to check relative links and route coverage. TypeScript checks unused imports and parameters. There is no separate lint configuration.

## Acceptance examples

| Test Case ID | Description | Expected Outcome |
|---|---|---|
| `TC-001` | Browser A creates timed room, Browser B joins. | Realtime text communication works, DB stores encrypted data. |
| `TC-002` | Last active member closes the tab/leaves. | The room closes after reconnect and empty-room grace, or at its earlier expiry. |
| `TC-003` | Open room registered in matchmaking shard. | Selecting "Random Chat" assigns user to the open room. |
| `TC-004` | 12 users are in a P2P room. User 13 attempts join. | Join is rejected with "Room is Full" message. |
| `TC-005` | 3 out of 4 users tap "NUKE CHAT". | Nuke triggers, explosion screen plays, all users disconnected. |
| `TC-006` | User A is in Room A, tries to join Room B. | Join is rejected due to One Room Rule session lock. |
| `TC-007` | One presenter and 50 students on one IP connect and immediately reconnect. | Exactly 51 distinct IDs, same presenter and threshold of 26. |
| `TC-008` | File bytes differ from the declared checksum. | No download link is shown. A clean retry can complete. |
