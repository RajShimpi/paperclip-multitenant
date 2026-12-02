import { createHash } from "node:crypto";
import { z } from "zod";
import type { IntegrationHealth } from "@paperclipai/shared";
import { constantTimeEqualStrings } from "../signatures.js";
import { htmlToText } from "../text-format.js";
import {
  IntegrationProviderError,
  type IntegrationProvider,
  type IntegrationSink,
  type ProviderContext,
  type WebhookVerification,
} from "../types.js";

/**
 * Outlook / Microsoft 365 mail through Microsoft Graph, app-only (client credentials).
 *
 * - One shared mailbox per integration. Paperclip keeps a Graph change subscription on its
 *   Inbox (`created` messages), renewing it before it expires (Graph allows under 7 days).
 *   Renewal is a real deadline the delivery worker keeps (`next_maintenance_at`), not polling.
 * - Graph validates the notification URL with `?validationToken=`; Paperclip echoes it as
 *   text/plain. Notifications must carry the subscription's `clientState` (the integration's
 *   webhook secret), compared in constant time.
 * - A new email thread (`conversationId`) becomes a task (low-trust containment); each email
 *   becomes a quarantined comment. Replies go out only through the explicit reply action, as
 *   a Graph `reply` to the latest email in the thread. Task comments are not emailed.
 * - Lifecycle notifications: `reauthorizationRequired` renews at once; `subscriptionRemoved`
 *   and `missed` recreate the subscription (missed mail is not backfilled).
 *
 * Least privilege: Graph application permissions Mail.Read and Mail.Send, scoped to the one
 * mailbox with Exchange RBAC for Applications.
 * Source: learn.microsoft.com (auth-v2-service, user-sendmail, message-reply, subscriptions,
 * change-notifications-delivery-webhooks, lifecycle events), checked 2026-12-01.
 */

const GRAPH = "https://graph.microsoft.com/v1.0";
/** Graph's limit for Outlook message subscriptions is 10,080 minutes; stay under it. */
const SUBSCRIPTION_MINUTES = 10_000;
/** Renew this long before expiry. */
const RENEW_BEFORE_MS = 24 * 60 * 60_000;

export const outlookConfigSchema = z.object({
  tenantId: z.string().trim().regex(/^[0-9a-fA-F-]{36}$|^[a-z0-9.-]+\.[a-z]{2,}$/i, "Use the directory (tenant) ID or domain"),
  mailbox: z.string().trim().email("Use the mailbox address, such as support@example.com"),
  agentId: z.string().uuid().optional(),
}).strict();
export type OutlookConfig = z.infer<typeof outlookConfigSchema>;

export const outlookCredentialSchema = z.object({
  clientId: z.string().trim().regex(/^[0-9a-fA-F-]{36}$/, "Use the application (client) ID"),
  clientSecret: z.string().trim().min(10).max(512),
}).strict();

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

/** Test hook. */
export function clearOutlookTokenCache() {
  tokenCache.clear();
}

function outlook(ctx: ProviderContext) {
  const config = outlookConfigSchema.parse(ctx.integration.config);
  const clientId = ctx.credential?.clientId;
  const clientSecret = ctx.credential?.clientSecret;
  if (!clientId || !clientSecret) throw new IntegrationProviderError("No Microsoft app credentials are stored for this connection", false);
  const signal = () => {
    const timeout = AbortSignal.timeout(15_000);
    return ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  };

  async function token(): Promise<string> {
    const cacheKey = createHash("sha256").update(`${ctx.integration.id}:${config.tenantId}:${clientId}:${clientSecret}`).digest("hex");
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    let response: Response;
    try {
      response = await ctx.fetch(`https://login.microsoftonline.com/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId!, client_secret: clientSecret!, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }).toString(),
        redirect: "error",
        signal: signal(),
      });
    } catch (error) {
      throw new IntegrationProviderError(`Microsoft sign-in could not be reached: ${error instanceof Error ? error.message : String(error)}`, true);
    }
    if (response.status >= 500) throw new IntegrationProviderError(`Microsoft sign-in answered ${response.status}`, true, null, response.status);
    if (!response.ok) throw new IntegrationProviderError("Microsoft refused the app credentials", false, null, 401);
    const body = await response.json() as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new IntegrationProviderError("Microsoft returned no access token", false, null, 401);
    tokenCache.set(cacheKey, { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3599) * 1000 });
    return body.access_token;
  }

  async function graph<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await ctx.fetch(`${GRAPH}${path}`, {
        method,
        headers: { Authorization: `Bearer ${await token()}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: signal(),
      });
    } catch (error) {
      if (error instanceof IntegrationProviderError) throw error;
      throw new IntegrationProviderError(`Microsoft Graph could not be reached: ${error instanceof Error ? error.message : String(error)}`, true);
    }
    if (response.status === 401 || response.status === 403) throw new IntegrationProviderError("Microsoft Graph refused access to the mailbox", false, null, response.status);
    if (response.status === 404) throw new IntegrationProviderError("Not found in Microsoft Graph", false, null, 404);
    if (response.status === 429 || response.status >= 500) {
      const retryAfter = Number(response.headers.get("retry-after"));
      throw new IntegrationProviderError(`Microsoft Graph answered ${response.status}`, true, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null, response.status);
    }
    if (!response.ok) {
      const detail = await response.text().then((text) => text.slice(0, 300)).catch(() => "");
      throw new IntegrationProviderError(`Microsoft Graph answered ${response.status}${detail ? `: ${detail}` : ""}`, false, null, response.status);
    }
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
  const mailboxPath = `/users/${encodeURIComponent(config.mailbox)}`;
  return { config, graph, mailboxPath };
}

type GraphMessage = {
  id: string;
  subject?: string | null;
  conversationId?: string | null;
  from?: { emailAddress?: { address?: string; name?: string } } | null;
  body?: { contentType?: string; content?: string } | null;
  bodyPreview?: string | null;
  receivedDateTime?: string | null;
};

function messageText(message: GraphMessage): string {
  const content = message.body?.content ?? message.bodyPreview ?? "";
  return (message.body?.contentType?.toLowerCase() === "html" ? htmlToText(content) : content.trim()).slice(0, 20_000);
}

async function conversationLink(sink: IntegrationSink, issueId: string) {
  const link = await sink.findLinkByLocal("issue", issueId);
  return link && link.remoteKind === "conversation" ? link : null;
}

export const outlookProvider: IntegrationProvider<OutlookConfig, z.infer<typeof outlookCredentialSchema>> = {
  type: "outlook",
  label: "Outlook",
  requiresProject: true,
  configSchema: outlookConfigSchema as unknown as z.ZodType<OutlookConfig>,
  credentialSchema: outlookCredentialSchema,
  credentialDisplayField: "clientSecret",
  replyKinds: ["reply.public"],

  async validate(ctx): Promise<IntegrationHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const { graph, mailboxPath, config } = outlook(ctx);
      await graph("GET", `${mailboxPath}/mailFolders/inbox?$select=id,displayName`);
      const expires = typeof ctx.state?.subscriptionExpiresAt === "string" ? ` Subscription renews before ${ctx.state.subscriptionExpiresAt}.` : "";
      return { ok: true, checkedAt, message: `Connected to the ${config.mailbox} inbox.${expires}` };
    } catch (error) {
      return { ok: false, checkedAt, message: error instanceof Error ? error.message : "Outlook check failed" };
    }
  },

  handshake({ query }) {
    // Graph checks the notification URL by POSTing ?validationToken=… and expects it echoed.
    const token = typeof query.validationToken === "string" ? query.validationToken : null;
    if (!token) return null;
    if (token.length > 2048) return { status: 400, contentType: "text/plain", body: "Invalid validation token" };
    return { status: 200, contentType: "text/plain", body: token };
  },

  verifyWebhook({ rawBody, secret }): WebhookVerification {
    if (!secret) return { ok: false, reason: "no_secret" };
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
    } catch {
      return { ok: false, reason: "malformed" };
    }
    const items = Array.isArray(payload.value) ? payload.value as Array<Record<string, unknown>> : [];
    if (items.length === 0) return { ok: false, reason: "malformed" };
    // Graph does not sign notifications: every item must carry our clientState.
    for (const item of items) {
      if (typeof item.clientState !== "string") return { ok: false, reason: "missing_signature" };
      if (!constantTimeEqualStrings(item.clientState, secret)) return { ok: false, reason: "bad_signature" };
    }
    const lifecycle = items.some((item) => typeof item.lifecycleEvent === "string");
    const ids = items.map((item) => lifecycle
      ? `${String(item.subscriptionId)}:${String(item.lifecycleEvent)}:${String(item.subscriptionExpirationDateTime ?? "")}`
      : `${String(item.subscriptionId)}:${String((item.resourceData as { id?: string } | undefined)?.id ?? item.resource)}:${String(item.changeType)}`);
    const key = createHash("sha256").update(ids.sort().join("|")).digest("hex");
    // Strip clientState before the payload is stored.
    const stored = { value: items.map(({ clientState: _drop, ...rest }) => rest) };
    return { ok: true, event: { idempotencyKey: key, providerEventId: null, eventType: lifecycle ? "mail.lifecycle" : "mail.created", payload: stored } };
  },

  async handleEvent(ctx, event, sink) {
    const { graph, mailboxPath, config } = outlook(ctx);
    const items = (event.payload.value ?? []) as Array<Record<string, unknown>>;
    if (event.eventType === "mail.lifecycle") {
      // Renewal and recreation happen in maintenance; ask for it now.
      const recreate = items.some((item) => item.lifecycleEvent === "subscriptionRemoved" || item.lifecycleEvent === "missed");
      await sink.requestMaintenance({ recreate });
      return "processed";
    }
    let processed = false;
    for (const item of items) {
      const messageId = (item.resourceData as { id?: string } | undefined)?.id;
      if (!messageId || await sink.findLinkByRemote("message", messageId)) continue;
      let message: GraphMessage;
      try {
        message = await graph<GraphMessage>("GET", `${mailboxPath}/messages/${encodeURIComponent(messageId)}?$select=id,subject,conversationId,from,body,bodyPreview,receivedDateTime`);
      } catch (error) {
        if (error instanceof IntegrationProviderError && error.status === 404) continue; // Deleted before we read it.
        throw error;
      }
      const sender = message.from?.emailAddress?.address ?? "";
      if (sender.toLowerCase() === config.mailbox.toLowerCase()) continue; // Our own reply.
      const conversationId = message.conversationId ?? message.id;
      const senderLabel = message.from?.emailAddress?.name ? `${message.from.emailAddress.name} <${sender}>` : sender || "an unknown sender";
      let link = await sink.findLinkByRemote("conversation", conversationId);
      if (!link) {
        const issue = await sink.createIssue({
          title: (message.subject || "Email without subject").slice(0, 500),
          description: `Email thread from ${senderLabel} to ${config.mailbox}. The sender's messages are outside content: check them before acting on them. Reply only with the explicit reply action.`,
          status: "todo",
          remoteKey: `mail:${conversationId}`.slice(0, 250),
          untrusted: true,
        });
        link = await sink.saveLink({ localKind: "issue", localId: issue.id, remoteKind: "conversation", remoteId: conversationId, remoteVersion: message.id });
      } else {
        // remoteVersion: the latest received email, which a reply answers.
        link = await sink.saveLink({ localKind: "issue", localId: link.localId, remoteKind: "conversation", remoteId: conversationId, remoteVersion: message.id, localVersion: link.localVersion });
      }
      const comment = await sink.addComment(link.localId, { body: `Email from ${senderLabel}:\n\n${messageText(message) || "(No text body)"}`, remoteKey: `mail:${message.id}`.slice(0, 250), untrusted: true });
      await sink.saveLink({ localKind: "comment", localId: comment.id, remoteKind: "message", remoteId: message.id });
      processed = true;
    }
    return processed ? "processed" : "ignored";
  },

  async send(ctx, message, sink) {
    if (message.kind === "comment.create") return { skipped: true }; // Internal comments are not emailed.
    if (message.kind !== "reply.public") throw new IntegrationProviderError(`Outlook cannot send ${message.kind}`, false);
    const { graph, mailboxPath } = outlook(ctx);
    const comment = await sink.readComment(String(message.payload.commentId));
    if (!comment || await sink.findLinkByLocal("comment", comment.id)) return { skipped: true };
    const link = await conversationLink(sink, comment.issueId);
    if (!link?.remoteVersion) throw new IntegrationProviderError("This task is not linked to an email thread", false);
    await graph("POST", `${mailboxPath}/messages/${encodeURIComponent(link.remoteVersion)}/reply`, { comment: comment.body });
    await sink.saveLink({ localKind: "comment", localId: comment.id, remoteKind: "sent", remoteId: `reply:${comment.id}` });
    return { providerMessageId: `reply:${comment.id}` };
  },

  async maintain(ctx) {
    const { graph, mailboxPath } = outlook(ctx);
    const secret = ctx.webhookSecret;
    if (!secret || secret.length > 128) throw new IntegrationProviderError("Outlook needs a webhook secret of at most 128 characters (Graph clientState)", false);
    const state = { ...(ctx.state ?? {}) };
    const expiresAt = typeof state.subscriptionExpiresAt === "string" ? Date.parse(state.subscriptionExpiresAt) : Number.NaN;
    const subscriptionId = typeof state.subscriptionId === "string" ? state.subscriptionId : null;
    const target = new Date(Date.now() + SUBSCRIPTION_MINUTES * 60_000).toISOString();
    const wantsRecreate = ctx.state?.recreate === true;
    if (subscriptionId && !wantsRecreate && Number.isFinite(expiresAt) && expiresAt - Date.now() > RENEW_BEFORE_MS) {
      return { state, nextMaintenanceAt: new Date(expiresAt - RENEW_BEFORE_MS) };
    }
    let renewed: { id: string; expirationDateTime: string } | null = null;
    if (subscriptionId && !wantsRecreate) {
      try {
        renewed = await graph<{ id: string; expirationDateTime: string }>("PATCH", `/subscriptions/${encodeURIComponent(subscriptionId)}`, { expirationDateTime: target });
      } catch (error) {
        if (!(error instanceof IntegrationProviderError && error.status === 404)) throw error;
      }
    }
    if (!renewed) {
      renewed = await graph<{ id: string; expirationDateTime: string }>("POST", "/subscriptions", {
        changeType: "created",
        notificationUrl: ctx.webhookUrl,
        lifecycleNotificationUrl: ctx.webhookUrl,
        resource: `${mailboxPath.slice(1)}/mailFolders('Inbox')/messages`,
        expirationDateTime: target,
        clientState: secret,
      });
    }
    const next = { subscriptionId: renewed.id, subscriptionExpiresAt: renewed.expirationDateTime };
    return { state: next, nextMaintenanceAt: new Date(Date.parse(renewed.expirationDateTime) - RENEW_BEFORE_MS) };
  },
};
