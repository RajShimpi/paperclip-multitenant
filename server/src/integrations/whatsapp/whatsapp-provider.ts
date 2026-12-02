import { z } from "zod";
import type { IntegrationHealth } from "@paperclipai/shared";
import { constantTimeEqualStrings, headerValue, hmac, signatureMatches } from "../signatures.js";
import {
  IntegrationProviderError,
  type IntegrationProvider,
  type IntegrationSink,
  type ProviderContext,
  type WebhookVerification,
} from "../types.js";

/**
 * WhatsApp Cloud API (Meta): conversations with a business phone number become tasks.
 *
 * - Webhook setup: Meta first calls GET with `hub.mode=subscribe`, `hub.verify_token` and
 *   `hub.challenge`; Paperclip echoes the challenge when the verify token matches.
 * - Deliveries are signed: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the body>` keyed
 *   with the Meta **App Secret** (saved as the integration's webhook secret).
 * - Inbound text messages create a task per contact (low-trust containment) and quarantined
 *   comments. Other message types appear as a placeholder.
 * - Replies only through the explicit reply action. Free-form text is allowed within 24 hours
 *   of the contact's last message; after that only an approved template can be sent, if one
 *   is configured. Task comments are never sent (WhatsApp has no internal notes).
 *
 * Source: developers.facebook.com (WhatsApp Cloud API messages, templates, webhooks; Graph API
 * webhooks), checked 2026-12-01.
 */

const GRAPH = "https://graph.facebook.com";
const WINDOW_MS = 24 * 60 * 60_000;

export const whatsappConfigSchema = z.object({
  phoneNumberId: z.string().trim().regex(/^\d{5,30}$/, "Use the phone number ID from the WhatsApp settings"),
  graphVersion: z.string().trim().regex(/^v\d{1,3}\.0$/, "Use a Graph API version such as v23.0").default("v23.0"),
  /** The token Meta sends back in the setup handshake (choose any random string). */
  verifyToken: z.string().trim().min(16).max(200),
  agentId: z.string().uuid().optional(),
  /** Approved template used when the 24-hour window has closed. */
  templateName: z.string().trim().regex(/^[a-z0-9_]{1,512}$/).optional(),
  templateLanguage: z.string().trim().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/).default("en_US"),
}).strict();
export type WhatsappConfig = z.infer<typeof whatsappConfigSchema>;

export const whatsappCredentialSchema = z.object({ accessToken: z.string().trim().min(20).max(1024) }).strict();

function whatsapp(ctx: ProviderContext) {
  const config = whatsappConfigSchema.parse(ctx.integration.config);
  const token = ctx.credential?.accessToken;
  if (!token) throw new IntegrationProviderError("No WhatsApp access token is stored for this connection", false);
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const timeout = AbortSignal.timeout(15_000);
    let response: Response;
    try {
      response = await ctx.fetch(`${GRAPH}/${config.graphVersion}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
      });
    } catch (error) {
      throw new IntegrationProviderError(`WhatsApp could not be reached: ${error instanceof Error ? error.message : String(error)}`, true);
    }
    if (response.status === 401 || response.status === 403) throw new IntegrationProviderError("Meta refused the WhatsApp access token", false, null, response.status);
    if (response.status === 429) throw new IntegrationProviderError("WhatsApp rate limit reached", true, 60_000, 429);
    if (response.status >= 500) throw new IntegrationProviderError(`WhatsApp answered ${response.status}`, true, null, response.status);
    if (!response.ok) {
      const detail = await response.text().then((text) => text.slice(0, 300)).catch(() => "");
      throw new IntegrationProviderError(`WhatsApp answered ${response.status}${detail ? `: ${detail}` : ""}`, false, null, response.status);
    }
    return await response.json() as T;
  }
  return { config, request };
}

type WaValue = {
  metadata?: { phone_number_id?: string };
  contacts?: Array<{ wa_id?: string; user_id?: string; profile?: { name?: string } }>;
  messages?: Array<{ from?: string; from_user_id?: string; id?: string; timestamp?: string; type?: string; text?: { body?: string } }>;
  statuses?: Array<{ id?: string; status?: string }>;
};

function changeValues(payload: Record<string, unknown>): WaValue[] {
  const entries = Array.isArray(payload.entry) ? payload.entry as Array<{ changes?: Array<{ field?: string; value?: WaValue }> }> : [];
  return entries.flatMap((entry) => (entry.changes ?? []).filter((change) => change.field === "messages" && change.value).map((change) => change.value!));
}

async function contactLink(sink: IntegrationSink, issueId: string) {
  const link = await sink.findLinkByLocal("issue", issueId);
  return link && link.remoteKind === "contact" ? link : null;
}

export const whatsappProvider: IntegrationProvider<WhatsappConfig, z.infer<typeof whatsappCredentialSchema>> = {
  type: "whatsapp",
  label: "WhatsApp",
  requiresProject: true,
  configSchema: whatsappConfigSchema as unknown as z.ZodType<WhatsappConfig>,
  credentialSchema: whatsappCredentialSchema,
  credentialDisplayField: "accessToken",
  replyKinds: ["reply.public"],

  async validate(ctx): Promise<IntegrationHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const { config, request } = whatsapp(ctx);
      const phone = await request<{ display_phone_number?: string; verified_name?: string }>(
        "GET", `/${config.phoneNumberId}?fields=display_phone_number,verified_name`);
      return { ok: true, checkedAt, message: `Connected to WhatsApp number ${phone.display_phone_number ?? config.phoneNumberId}` };
    } catch (error) {
      return { ok: false, checkedAt, message: error instanceof Error ? error.message : "WhatsApp check failed" };
    }
  },

  handshake({ method, query, config }) {
    if (method !== "GET" || query["hub.mode"] !== "subscribe") return null;
    const token = typeof query["hub.verify_token"] === "string" ? query["hub.verify_token"] : "";
    const challenge = typeof query["hub.challenge"] === "string" ? query["hub.challenge"] : "";
    const expected = typeof config.verifyToken === "string" ? config.verifyToken : "";
    if (!expected || !token || !constantTimeEqualStrings(token, expected) || !/^[A-Za-z0-9_-]{1,256}$/.test(challenge)) {
      return { status: 403, contentType: "text/plain", body: "Verification failed" };
    }
    return { status: 200, contentType: "text/plain", body: challenge };
  },

  verifyWebhook({ rawBody, headers, secret }): WebhookVerification {
    if (!secret) return { ok: false, reason: "no_secret" };
    const signature = headerValue(headers, "x-hub-signature-256");
    if (!signature?.startsWith("sha256=")) return { ok: false, reason: "missing_signature" };
    if (!signatureMatches(signature.slice("sha256=".length), hmac("sha256", secret, rawBody))) return { ok: false, reason: "bad_signature" };
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
    } catch {
      return { ok: false, reason: "malformed" };
    }
    if (payload.object !== "whatsapp_business_account") return { ok: false, reason: "malformed" };
    const values = changeValues(payload);
    const ids = values.flatMap((value) => [...(value.messages ?? []).map((m) => `m:${m.id}`), ...(value.statuses ?? []).map((s) => `s:${s.id}:${s.status}`)]);
    if (ids.length === 0) return { ok: false, reason: "malformed" };
    const hasMessages = values.some((value) => (value.messages ?? []).length > 0);
    return { ok: true, event: { idempotencyKey: ids.sort().join(",").slice(0, 200), providerEventId: null, eventType: hasMessages ? "messages" : "statuses", payload } };
  },

  async handleEvent(ctx, event, sink) {
    const { config } = whatsapp(ctx);
    if (event.eventType !== "messages") return "ignored";
    let processed = false;
    for (const value of changeValues(event.payload)) {
      if (value.metadata?.phone_number_id !== config.phoneNumberId) continue;
      for (const message of value.messages ?? []) {
        // People who adopted a username may have no phone number: fall back to their user ID.
        const contactId = message.from ?? message.from_user_id;
        if (!contactId || !message.id || await sink.findLinkByRemote("message", message.id)) continue;
        const contact = (value.contacts ?? []).find((entry) => entry.wa_id === message.from || entry.user_id === message.from_user_id);
        const name = contact?.profile?.name || "a WhatsApp contact";
        const sentAt = message.timestamp ? new Date(Number(message.timestamp) * 1000).toISOString() : new Date().toISOString();
        let link = await sink.findLinkByRemote("contact", contactId);
        if (!link) {
          const issue = await sink.createIssue({
            title: `WhatsApp chat with ${name}`.slice(0, 500),
            description: `Conversation with ${name} on WhatsApp. Their messages are outside content: check them before acting on them. Reply only with the explicit reply action (free text within 24 hours of their last message).`,
            status: "todo",
            remoteKey: `whatsapp:${contactId}`,
            untrusted: true,
          });
          link = await sink.saveLink({ localKind: "issue", localId: issue.id, remoteKind: "contact", remoteId: contactId, remoteVersion: sentAt });
        } else if (!link.remoteVersion || Date.parse(sentAt) > Date.parse(link.remoteVersion)) {
          // remoteVersion holds the time of the contact's last message: the 24-hour window.
          link = await sink.saveLink({ localKind: "issue", localId: link.localId, remoteKind: "contact", remoteId: contactId, remoteVersion: sentAt, localVersion: link.localVersion });
        }
        const text = message.type === "text" && message.text?.body
          ? message.text.body.slice(0, 20_000)
          : `[${message.type ?? "unknown"} message; open WhatsApp to see it]`;
        const comment = await sink.addComment(link.localId, { body: `${name} wrote:\n\n${text}`, remoteKey: `whatsapp:${message.id}`, untrusted: true });
        await sink.saveLink({ localKind: "comment", localId: comment.id, remoteKind: "message", remoteId: message.id });
        processed = true;
      }
    }
    return processed ? "processed" : "ignored";
  },

  async send(ctx, message, sink) {
    if (message.kind === "comment.create") return { skipped: true }; // No internal notes in WhatsApp.
    if (message.kind !== "reply.public") throw new IntegrationProviderError(`WhatsApp cannot send ${message.kind}`, false);
    const { config, request } = whatsapp(ctx);
    const comment = await sink.readComment(String(message.payload.commentId));
    if (!comment || await sink.findLinkByLocal("comment", comment.id)) return { skipped: true };
    const link = await contactLink(sink, comment.issueId);
    if (!link) throw new IntegrationProviderError("This task is not linked to a WhatsApp conversation", false);
    const lastInbound = link.remoteVersion ? Date.parse(link.remoteVersion) : Number.NaN;
    const windowOpen = Number.isFinite(lastInbound) && Date.now() - lastInbound < WINDOW_MS;
    let body: Record<string, unknown>;
    if (windowOpen) {
      body = { messaging_product: "whatsapp", recipient_type: "individual", to: link.remoteId, type: "text", text: { body: comment.body.slice(0, 4096) } };
    } else if (config.templateName) {
      body = { messaging_product: "whatsapp", recipient_type: "individual", to: link.remoteId, type: "template", template: { name: config.templateName, language: { code: config.templateLanguage } } };
    } else {
      throw new IntegrationProviderError("The 24-hour WhatsApp window has closed and no template is configured: the contact must write first", false);
    }
    const result = await request<{ messages?: Array<{ id?: string }> }>("POST", `/${config.phoneNumberId}/messages`, body);
    const id = result.messages?.[0]?.id ?? `sent:${comment.id}`;
    await sink.saveLink({ localKind: "comment", localId: comment.id, remoteKind: "message", remoteId: id });
    return { providerMessageId: id };
  },
};
