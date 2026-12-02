import type { RequestHandler } from "express";

/**
 * Baseline security headers for every response. A route that needs a stricter
 * policy (attachments, announcements) still sets its own header, which replaces
 * these.
 *
 * The default Content-Security-Policy restricts only framing, `<base>` and
 * plugins (`object-src`). A script policy would break the board UI, its plugin
 * slots and the Vite dev server, so an operator who wants one sets the full
 * policy with `PAPERCLIP_CSP`.
 *
 * - `PAPERCLIP_FRAME_ANCESTORS`: who may frame Paperclip (default `'self'`).
 * - `PAPERCLIP_CSP`: a full Content-Security-Policy that replaces the default.
 * - `PAPERCLIP_HSTS=false`: turns off Strict-Transport-Security, which is
 *   otherwise sent on HTTPS requests.
 */

export type SecurityHeadersOptions = {
  frameAncestors?: string;
  contentSecurityPolicy?: string | null;
  hsts?: boolean;
};

const FRAME_ANCESTORS_RE = /^[a-zA-Z0-9 '*:/._-]+$/;

export function resolveSecurityHeadersOptions(env: NodeJS.ProcessEnv = process.env): SecurityHeadersOptions {
  const frameAncestors = env.PAPERCLIP_FRAME_ANCESTORS?.trim() || "'self'";
  if (!FRAME_ANCESTORS_RE.test(frameAncestors)) {
    throw new Error("PAPERCLIP_FRAME_ANCESTORS contains characters a CSP source list cannot hold");
  }
  const csp = env.PAPERCLIP_CSP?.trim() || null;
  if (csp && /[\r\n]/.test(csp)) throw new Error("PAPERCLIP_CSP must be a single line");
  return {
    frameAncestors,
    contentSecurityPolicy: csp,
    hsts: env.PAPERCLIP_HSTS?.trim().toLowerCase() !== "false",
  };
}

export function securityHeaders(options: SecurityHeadersOptions = {}): RequestHandler {
  const frameAncestors = options.frameAncestors ?? "'self'";
  const csp = options.contentSecurityPolicy
    ?? `frame-ancestors ${frameAncestors}; base-uri 'self'; object-src 'none'`;
  const frameOptions = frameAncestors === "'self'" ? "SAMEORIGIN" : frameAncestors === "'none'" ? "DENY" : null;
  return (req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Content-Security-Policy", csp);
    if (frameOptions) res.setHeader("X-Frame-Options", frameOptions);
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    res.setHeader("Permissions-Policy", "geolocation=(), payment=(), usb=()");
    if (options.hsts !== false && req.secure) {
      res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
    }
    next();
  };
}
