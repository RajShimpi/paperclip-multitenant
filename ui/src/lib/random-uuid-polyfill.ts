/**
 * Browsers expose `crypto.randomUUID` only in secure contexts (https or localhost). Opened
 * over a plain-http network address (e.g. http://192.168.0.150:3199), it is missing and any
 * screen that calls it fails to render. `crypto.getRandomValues` is available everywhere,
 * so build the same RFC 4122 version-4 UUID from it.
 */
if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID !== "function"
  && typeof globalThis.crypto.getRandomValues === "function") {
  Object.defineProperty(globalThis.crypto, "randomUUID", {
    configurable: true,
    writable: true,
    value: function randomUUID(): `${string}-${string}-${string}-${string}-${string}` {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6]! & 0x0f) | 0x40;
      bytes[8] = (bytes[8]! & 0x3f) | 0x80;
      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
  });
}
export {};
