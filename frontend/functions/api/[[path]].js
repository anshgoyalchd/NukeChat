// Forward the original method, query, session headers and body to the room Worker.
// Keeping this under /api leaves static pages and the SPA fallback on Pages.
export function onRequest({ env, request }) {
  return env.ROOM_API.fetch(request);
}
