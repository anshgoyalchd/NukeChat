# Working on Nuke Chat

Start with the [README](README.md), [architecture](docs/ARCHITECTURE.md) and the code for the workflow you are changing. Check Git status first. Preserve other work in the tree.

## Where changes belong

- Keep screens in `frontend/src/components` and transport lifecycle in `frontend/src/hooks`. Use PascalCase for React components and `useName.ts` for hooks.
- Keep HTTP validation and routing in `backend/src/index.ts`. Room state, sockets and alarms belong in RoomDO. MatchmakingDO owns registrations. Preserve Durable Object names, bindings and migration history.
- Reuse `shared` for contracts, identifiers and room code normalization. Keep Node-only code out of browser and Worker bundles.
- Check the LAN daemon and fallback client whenever a room protocol changes. They have independent runtime state. Keep local test utilities under `scripts`.

## Changing behavior

Search existing implementations before adding a file. Extend the existing owner of a behavior and remove superseded paths only after checking imports, dynamic loading, public URLs, caches, build scripts and deployment settings. Preserve compatibility and explain migration decisions. Flag uncertain files for review.

Use TypeScript in the applications and CommonJS for Node scripts. Match nearby formatting. Prefer existing packages and native APIs. Justify new dependencies, install them in the owning workspace and update the root lockfile. Avoid unrelated version changes.

Keep credentials, local certificates, downloaded skills, temporary reports and debug output out of Git. Never log host keys, connection URLs or message bodies. Use local synthetic rooms. Ask before publishing, changing production data or removing migration history.

## Before finishing

1. Update regression tests alongside changed code. Keep valid failing tests and explain any unverified behavior.
2. Update existing [API](docs/API.md), [architecture](docs/ARCHITECTURE.md), [deployment](docs/DEPLOYMENT.md) and environment examples whenever their contracts change. Keep the historical PRD separate from current behavior. Avoid duplicate guides and extra reports.
3. Run `npm run check:docs`, `npm run typecheck`, `npm test`, `npm run test:worker`, `npm run test:browser` and `npm run build`. See [testing](docs/TESTING.md) for Chrome and large transfers. Run any configured lint checks and `git diff --check`. Record skipped checks and remaining limitations.
4. Inspect the final diff for generated files and stale references. Keep changes reviewable. GitHub main and direct Wrangler releases are separate actions.
