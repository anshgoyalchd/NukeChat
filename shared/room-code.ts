/** Canonical identifier shared by links, local sessions, HTTP and Durable Object names. */
export function normalizeRoomCode(value: unknown): string {
  if (typeof value !== "string") return "";
  const code = value.trim().toUpperCase();
  if (/^[A-Z0-9]{4}-?[A-Z0-9]{4}$/.test(code) || /^\d{3}-?\d{3}$/.test(code)) {
    return code.replace("-", "");
  }
  const legacy = /^([A-Z]{1,8})-?(\d{4})$/.exec(code);
  return legacy ? legacy[1] + "-" + legacy[2] : "";
}
