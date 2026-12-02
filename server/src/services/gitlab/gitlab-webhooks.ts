import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Inbound GitLab webhook verification (docs.gitlab.com, checked 2026-12-01):
 *
 * - Signing token (GitLab 19.1+, Standard Webhooks): headers `webhook-id`,
 *   `webhook-timestamp` and `webhook-signature` ("v1,<base64>" entries, space-separated).
 *   The signature is HMAC-SHA256 over `${id}.${timestamp}.${rawBody}`, keyed by the
 *   base64 part of the `whsec_…` key.
 * - Secret token (older): `X-Gitlab-Token` carries the shared secret in plain text.
 *
 * When a link has a signing key, only a valid signature is accepted, so an attacker
 * cannot downgrade to the weaker token check. Timestamps outside ±5 minutes are rejected
 * (replay window). The delivery ID (`webhook-id`, else `Idempotency-Key`, else
 * `X-Gitlab-Event-UUID`) deduplicates retries.
 */

export const GITLAB_WEBHOOK_TOLERANCE_SECONDS = 300;

export type GitlabWebhookSecrets = { signingKey?: string | null; secretToken?: string | null };

export type GitlabWebhookVerification =
  | { ok: true; verifiedBy: "signature" | "secret_token"; deliveryId: string; eventName: string }
  | { ok: false; reason: "no_secret_configured" | "missing_signature" | "bad_signature" | "stale_timestamp" | "missing_token" | "bad_token" | "missing_delivery_id" };

type HeaderBag = Record<string, string | string[] | undefined>;

function header(headers: HeaderBag, name: string): string | null {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0] ?? null;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A new `whsec_` signing key and a random secret token for a webhook. */
export function generateGitlabWebhookSecrets(): { signingKey: string; secretToken: string } {
  return {
    signingKey: `whsec_${randomBytes(32).toString("base64")}`,
    secretToken: randomBytes(32).toString("base64url"),
  };
}

export function signGitlabWebhook(signingKey: string, id: string, timestamp: string, rawBody: Buffer | string): string {
  const key = Buffer.from(signingKey.replace(/^whsec_/, ""), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(rawBody).digest("base64");
  return `v1,${signature}`;
}

export function verifyGitlabWebhook(input: {
  headers: HeaderBag;
  rawBody: Buffer;
  secrets: GitlabWebhookSecrets;
  now?: Date;
}): GitlabWebhookVerification {
  const deliveryId = header(input.headers, "webhook-id")
    ?? header(input.headers, "idempotency-key")
    ?? header(input.headers, "x-gitlab-event-uuid");
  const eventName = header(input.headers, "x-gitlab-event") ?? "unknown";

  if (input.secrets.signingKey) {
    const id = header(input.headers, "webhook-id");
    const timestamp = header(input.headers, "webhook-timestamp");
    const signatures = header(input.headers, "webhook-signature");
    if (!id || !timestamp || !signatures) return { ok: false, reason: "missing_signature" };
    const seconds = Number(timestamp);
    const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
    if (!Number.isFinite(seconds) || Math.abs(nowSeconds - seconds) > GITLAB_WEBHOOK_TOLERANCE_SECONDS) {
      return { ok: false, reason: "stale_timestamp" };
    }
    const expected = Buffer.from(signGitlabWebhook(input.secrets.signingKey, id, timestamp, input.rawBody));
    const matched = signatures.split(" ").some((candidate) => safeEqual(Buffer.from(candidate.trim()), expected));
    if (!matched) return { ok: false, reason: "bad_signature" };
    return { ok: true, verifiedBy: "signature", deliveryId: id, eventName };
  }

  if (input.secrets.secretToken) {
    const token = header(input.headers, "x-gitlab-token");
    if (!token) return { ok: false, reason: "missing_token" };
    if (!safeEqual(Buffer.from(token), Buffer.from(input.secrets.secretToken))) return { ok: false, reason: "bad_token" };
    if (!deliveryId) return { ok: false, reason: "missing_delivery_id" };
    return { ok: true, verifiedBy: "secret_token", deliveryId, eventName };
  }

  return { ok: false, reason: "no_secret_configured" };
}
