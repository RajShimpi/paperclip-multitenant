import { createHmac, timingSafeEqual } from "node:crypto";

/** Webhook signature helpers. Every comparison is constant-time. */

export function hmac(algorithm: "sha1" | "sha256", secret: string, data: Buffer | string): Buffer {
  return createHmac(algorithm, secret).update(data).digest();
}

export function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

/** Compares a hex or base64 signature string with the expected digest. */
export function signatureMatches(given: string, expected: Buffer, encodings: ReadonlyArray<"hex" | "base64"> = ["hex"]): boolean {
  const value = given.trim();
  for (const encoding of encodings) {
    if (encoding === "hex" && /^[0-9a-fA-F]+$/.test(value) && safeEqual(Buffer.from(value.toLowerCase(), "hex"), expected)) return true;
    if (encoding === "base64" && /^[A-Za-z0-9+/=_-]+$/.test(value)) {
      const decoded = Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
      if (safeEqual(decoded, expected)) return true;
    }
  }
  return false;
}

export function constantTimeEqualStrings(a: string, b: string): boolean {
  return safeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] ?? null : value ?? null;
}
