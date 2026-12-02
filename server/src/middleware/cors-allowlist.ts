import type { RequestHandler } from "express";

/**
 * CORS for `/api`, by explicit allow-list only (`PAPERCLIP_CORS_ORIGINS`,
 * comma-separated origins such as `https://ops.example.com`). With no list, no
 * CORS headers are sent, and browsers keep cross-origin requests blocked (the
 * default, and the same behavior as before this middleware existed).
 *
 * An allow-listed origin gets credentialed access. It is never `*`. Its
 * mutations still pass the board CSRF guard, which also trusts these origins.
 */

const ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const ALLOWED_HEADERS = "Content-Type, Authorization, X-Paperclip-Run-Id, X-Paperclip-Invite-Token";
const PREFLIGHT_MAX_AGE_SECONDS = "600";

export function parseCorsOrigins(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw.split(",").map((value) => value.trim()).filter(Boolean).map((value) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`PAPERCLIP_CORS_ORIGINS entry is not a URL: ${value}`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error(`PAPERCLIP_CORS_ORIGINS entry must be http(s): ${value}`);
    }
    if (url.pathname !== "/" || url.search || url.hash) {
      throw new Error(`PAPERCLIP_CORS_ORIGINS entry must be an origin without a path: ${value}`);
    }
    return url.origin.toLowerCase();
  });
}

let memo: { raw: string | undefined; origins: string[] } | null = null;

/** The parsed allow-list, re-parsed only when the variable changes. */
export function configuredCorsOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.PAPERCLIP_CORS_ORIGINS;
  if (memo && memo.raw === raw) return memo.origins;
  memo = { raw, origins: parseCorsOrigins(raw) };
  return memo.origins;
}

export function corsAllowlist(origins: readonly string[]): RequestHandler {
  const allowed = new Set(origins.map((origin) => origin.toLowerCase()));
  return (req, res, next) => {
    const origin = req.header("origin");
    if (!origin || allowed.size === 0) return next();
    res.vary("Origin");
    if (!allowed.has(origin.toLowerCase())) return next();
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    if (req.method === "OPTIONS" && req.header("access-control-request-method")) {
      res.setHeader("Access-Control-Allow-Methods", ALLOWED_METHODS);
      res.setHeader("Access-Control-Allow-Headers", ALLOWED_HEADERS);
      res.setHeader("Access-Control-Max-Age", PREFLIGHT_MAX_AGE_SECONDS);
      res.status(204).end();
      return;
    }
    next();
  };
}
