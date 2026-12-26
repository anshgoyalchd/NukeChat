# Deployment and rollback

Cloudflare hosts the [Pages site](https://nuke-chat.pages.dev/) and the [Worker](https://nuke-chat-backend.ansh-goyalchd.workers.dev/api/ping) separately. The Pages project uses direct upload. GitHub stores source on main. The Pages production branch label is production.

## Prepare

Use Node 24 and the Wrangler version installed by `npm ci`. Run the [regression checks](TESTING.md) before publishing. From the root, use `npx wrangler login`, then `npx wrangler pages project list`. Confirm project `nuke-chat` and record the current production deployment and Worker version for rollback.

- [backend/wrangler.json](../backend/wrangler.json) sets the Worker name, compatibility flags, room capacities and shard count. Keep both Durable Object bindings and the existing v1 SQLite migration. Add a new migration tag for future class changes. Test additive schema upgrades against older rooms before deployment.
- For a local TURN provider, copy [backend/.dev.vars.example](../backend/.dev.vars.example) to `backend/.dev.vars`. Production uses `npx wrangler secret put METERED_API_KEY` and `npx wrangler secret put METERED_APP_NAME` from `backend`. Keep provider values out of Git and the frontend.
- The Pages build uses the public `VITE_BACKEND_URL` or the production Worker default for non-local hosts. Check local overrides before building. The Pages ROOM_API service binding must match the Worker name. Publish from the frontend directory so Wrangler includes the API function. Verify that /api/ping returns JSON on both origins. Keep the Worker CORS allowlist in sync with the Pages hostname.

## Publish

Run from the root after release approval. Check the Worker ping before proceeding with Pages. The Pages [Wrangler file](../frontend/wrangler.toml) specifies the project and output directory.

```sh
npm run build
npm run deploy --workspace backend
cd frontend
npx wrangler pages deploy dist --project-name nuke-chat --branch production
```

Verify the production alias, loaded asset names, sitemap and Worker ping. Test changes to live rooms only with permission. Search engine notification is separate and optional. From the root use `npm run indexnow --workspace frontend` only after publication.

## Roll back

In Cloudflare Pages open the project deployments and roll back to the recorded production build. For Worker issues, run `npx wrangler deployments list` from `backend`, verify the previous compatible version and run `npx wrangler rollback VERSION_ID`. Recheck the public endpoints. Code rollback does not restore deleted room data. For incompatible schema or binding changes, ship a compatible forward fix. Never remove migrations to force a rollback.

## LAN Meet

Run `npm run build` and `npm run offline:start` from the root. Use `npm run offline:build` for the fallback client alone. The daemon prefers `frontend/dist` over `offline-meet/client/dist`. Set `HTTP_PORT` to override 8080 and `PORT` to override HTTPS port 8443. HTTPS requires a locally provisioned compatible `offline-meet/server/certs/cert.pfx` and device trust. Provision fresh material for each deployment. Treat any previously tracked certificate bundle as exposed. Removing it from the current tree leaves earlier Git history intact.
