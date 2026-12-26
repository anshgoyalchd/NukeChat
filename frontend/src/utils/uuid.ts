/**
 * Safe UUID Generator
 * 
 * Standard crypto.randomUUID() is restricted to Secure Contexts (HTTPS and localhost).
 * When accessed via local LAN IP (e.g. http://192.168.x.x:8787), crypto.randomUUID is undefined.
 * getRandomValues is also available on ordinary HTTP LAN pages.
 */
export function safeRandomUUID(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join("-");
}
