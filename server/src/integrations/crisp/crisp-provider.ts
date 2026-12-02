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
 * Crisp: chat conversations become tasks in one Paperclip project.
 *
 * - Inbound: `message:send` (a visitor's message) creates the task on first contact, with
 *   low-trust containment, and adds the message as a quarantined comment.
 *   `session:set_state` resolved/unresolved finishes or reopens the task.
 *   Plugin hooks are signed: HMAC-SHA256 over `[timestamp;raw body]` with the plugin's signing
 *   secret (`X-Crisp-Signature`, `X-Crisp-Request-Timestamp`). Website hooks are not signed:
 *   they must carry the secret as `?key=` on the URL.
 * - Outbound: task comments become private notes; a public reply is sent only by the explicit
 *   reply endpoint. Optionally, finishing the task resolves the conversation.
 *
 * Source: docs.crisp.chat (REST API v1, plugin and website hooks), checked 2026-12-01.
 */

const API_BASE = "https://api.crisp.chat/v1";
/** Signed hooks older or newer than this are refused (replay protection). */
const MAX_SKEW_MS = 5 * 60_000;

export const crispConfigSchema = z.object({
  websiteId: z.string().trim().min(8).max(100).regex(/^[A-Za-z0-9-]+$/, "Use the website ID from Crisp settings"),
  hookMode: z.enum(["plugin", "website"]).default("plugin"),
  agentId: z.string().uuid().optional(),
  resolveOnDone: z.boolean().default(false),
}).strict();
export type CrispConfig = z.infer<typeof crispConfigSchema>;

export const crispCredentialSchema = z.object({
  identifier: z.string().trim().min(8).max(200),
  key: z.string().trim().min(16).max(512),
}).strict();

function crisp(ctx: ProviderContext) {
  const config = crispConfigSchema.parse(ctx.integration.config);
  const identifier = ctx.credential?.identifier;
  const key = ctx.credential?.key;
  if (!identifier || !key) throw new IntegrationProviderError("No Crisp plugin token is stored for this connection", false);
  const authorization = `Basic ${Buffer.from(`${identifier}:${key}`).toString("base64")}`;
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const timeout = AbortSignal.timeout(15_000);
    let response: Response;
    try {
      response = await ctx.fetch(`${API_BASE}${path}`, {
        method,
        headers: {
          Authorization: authorization,
          "X-Crisp-Tier": "plugin",
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
      });
    } catch (error) {
      throw new IntegrationProviderError(`Crisp could not be reached: ${error instanceof Error ? error.message : String(error)}`, true);
    }
    if (response.status === 401 || response.status === 403) throw new IntegrationProviderError("Crisp refused the plugin token", false, null, response.status);
    if (response.status === 429) throw new IntegrationProviderError("Crisp quota reached", true, 15 * 60_000, 429);
    if (response.status >= 500) throw new IntegrationProviderError(`Crisp answered ${response.status}`, true, null, response.status);
    if (!response.ok) {
      const detail = await response.text().then((text) => text.slice(0, 300)).catch(() => "");
      throw new IntegrationProviderError(`Crisp answered ${response.status}${detail ? `: ${detail}` : ""}`, false, null, response.status);
    }
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
  const conversation = (sessionId: string) => `/website/${encodeURIComponent(config.websiteId)}/conversation/${encodeURIComponent(sessionId)}`;
  return { config, request, conversation };
}

async function sessionLink(sink: IntegrationSink, issueId: string) {
  const link = await sink.findLinkByLocal("issue", issueId);
  return link && link.remoteKind === "session" ? link : null;
}

function timestampMs(raw: string | null): number | null {
  const value = Number(raw);
  if (!raw || !Number.isFinite(value) || value <= 0) return null;
  return value > 1e12 ? value : value * 1000;
}

export const crispProvider: IntegrationProvider<CrispConfig, z.infer<typeof crispCredentialSchema>> = {
  type: "crisp",
  label: "Crisp",
  requiresProject: true,
  configSchema: crispConfigSchema as unknown as z.ZodType<CrispConfig>,
  credentialSchema: crispCredentialSchema,
  credentialDisplayField: "key",
  replyKinds: ["reply.public"],

  async validate(ctx): Promise<IntegrationHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const { config, request } = crisp(ctx);
      const result = await request<{ data?: { name?: string; domain?: string } }>("GET", `/website/${encodeURIComponent(config.websiteId)}`);
      return { ok: true, checkedAt, message: `Connected to Crisp website ${result?.data?.name ?? result?.data?.domain ?? config.websiteId}` };
    } catch (error) {
      return { ok: false, checkedAt, message: error instanceof Error ? error.message : "Crisp check failed" };
    }
  },

  verifyWebhook({ rawBody, headers, query, secret, now }): WebhookVerification {
    if (!secret) return { ok: false, reason: "no_secret" };
    const signature = headerValue(headers, "x-crisp-signature");
    if (signature) {
      const timestamp = headerValue(headers, "x-crisp-request-timestamp");
      const at = timestampMs(timestamp);
      if (!timestamp || at === null) return { ok: false, reason: "missing_signature" };
      if (Math.abs(now.getTime() - at) > MAX_SKEW_MS) return { ok: false, reason: "stale" };
      const expected = hmac("sha256", secret, `[${timestamp};${rawBody.toString("utf8")}]`);
      if (!signatureMatches(signature, expected, ["hex", "base64"])) return { ok: false, reason: "bad_signature" };
    } else {
      // Website hooks are unsigned: the secret travels as ?key= on the hook URL.
      const key = typeof query.key === "string" ? query.key : null;
      if (!key) return { ok: false, reason: "missing_signature" };
      if (!constantTimeEqualStrings(key, secret)) return { ok: false, reason: "bad_signature" };
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
    } catch {
      return { ok: false, reason: "malformed" };
    }
    const event = typeof payload.event === "string" ? payload.event : null;
    const data = (payload.data ?? {}) as Record<string, unknown>;
    if (!event) return { ok: false, reason: "malformed" };
    const session = typeof data.session_id === "string" ? data.session_id : "";
    const unique = data.fingerprint !== undefined ? String(data.fingerprint) : String(payload.timestamp ?? data.timestamp ?? "");
    return { ok: true, event: { idempotencyKey: `${event}:${session}:${unique}`.slice(0, 200), providerEventId: null, eventType: event.slice(0, 80), payload } };
  },

  async handleEvent(ctx, event, sink) {
    const { config } = crisp(ctx);
    if (event.payload.website_id !== config.websiteId) return "ignored";
    const data = (event.payload.data ?? {}) as Record<string, unknown>;
    const sessionId = typeof data.session_id === "string" ? data.session_id : null;
    if (!sessionId) return "ignored";

    if (event.eventType === "message:send" && data.from === "user") {
      const user = (data.user ?? {}) as Record<string, unknown>;
      const nickname = typeof user.nickname === "string" && user.nickname ? user.nickname : "a visitor";
      let link = await sink.findLinkByRemote("session", sessionId);
      if (!link) {
        const issue = await sink.createIssue({
          title: `Crisp chat with ${nickname}`.slice(0, 500),
          description: `Chat conversation from ${nickname}, received through Crisp. The visitor's messages are outside content: check them before acting on them. Reply to the visitor only with the explicit reply action.`,
          status: "todo",
          remoteKey: `session:${sessionId}`,
          untrusted: true,
        });
        link = await sink.saveLink({
          localKind: "issue", localId: issue.id, remoteKind: "session", remoteId: sessionId,
          remoteUrl: `https://app.crisp.chat/website/${config.websiteId}/inbox/${sessionId}/`,
        });
      }
      const fingerprint = data.fingerprint !== undefined ? String(data.fingerprint) : null;
      if (fingerprint && await sink.findLinkByRemote("message", `${sessionId}:${fingerprint}`)) return "ignored";
      const content = data.type === "text" && typeof data.content === "string"
        ? data.content.slice(0, 20_000)
        : `[${String(data.type ?? "unknown")} message; open the conversation in Crisp to see it]`;
      const comment = await sink.addComment(link.localId, {
        body: `Visitor ${nickname} wrote:\n\n${content}`, remoteKey: `message:${sessionId}:${fingerprint ?? "?"}`, untrusted: true,
      });
      if (fingerprint) await sink.saveLink({ localKind: "comment", localId: comment.id, remoteKind: "message", remoteId: `${sessionId}:${fingerprint}` });
      return "processed";
    }

    if (event.eventType === "session:set_state") {
      const link = await sink.findLinkByRemote("session", sessionId);
      if (!link) return "ignored";
      const local = await sink.readIssue(link.localId);
      if (!local) return "ignored";
      if (data.state === "resolved" && local.status !== "done" && local.status !== "cancelled") {
        await sink.updateIssue(local.id, { status: "done" });
        return "processed";
      }
      if (data.state === "unresolved" && local.status === "done") {
        await sink.updateIssue(local.id, { status: "todo" });
        return "processed";
      }
    }
    return "ignored";
  },

  async send(ctx, message, sink) {
    const { config, request, conversation } = crisp(ctx);
    if (message.kind === "comment.create" || message.kind === "reply.public") {
      const comment = await sink.readComment(String(message.payload.commentId));
      if (!comment || await sink.findLinkByLocal("comment", comment.id)) return { skipped: true };
      const link = await sessionLink(sink, comment.issueId);
      if (!link) {
        if (message.kind === "reply.public") throw new IntegrationProviderError("This task is not linked to a Crisp conversation", false);
        return { skipped: true };
      }
      const isReply = message.kind === "reply.public";
      const result = await request<{ data?: { fingerprint?: number | string } }>("POST", `${conversation(link.remoteId)}/message`, {
        type: isReply ? "text" : "note",
        from: "operator",
        origin: "chat",
        content: isReply ? comment.body : `${comment.authorLabel} (Paperclip): ${comment.body}`,
      });
      const fingerprint = result?.data?.fingerprint !== undefined ? String(result.data.fingerprint) : `sent:${comment.id}`;
      await sink.saveLink({ localKind: "comment", localId: comment.id, remoteKind: "message", remoteId: `${link.remoteId}:${fingerprint}` });
      return { providerMessageId: fingerprint };
    }
    if (message.kind === "conversation.resolve") {
      if (!config.resolveOnDone) return { skipped: true };
      const link = await sessionLink(sink, String(message.payload.issueId));
      if (!link) return { skipped: true };
      await request("PATCH", `${conversation(link.remoteId)}/state`, { state: "resolved" });
      return { providerMessageId: link.remoteId };
    }
    throw new IntegrationProviderError(`Crisp cannot send ${message.kind}`, false);
  },

  outboundForActivity(activity) {
    if (activity.entityType !== "issue") return null;
    if ((activity.action === "issue.comment_added" || activity.action === "issue.comment.created") && typeof activity.details?.commentId === "string") {
      return { kind: "comment.create", payload: { commentId: activity.details.commentId }, issueId: activity.entityId };
    }
    if (activity.action === "issue.updated" && activity.details?.status === "done") {
      return { kind: "conversation.resolve", payload: { issueId: activity.entityId }, issueId: activity.entityId };
    }
    return null;
  },
};
