import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { IntegrationHealth } from "@paperclipai/shared";
import { htmlToText, textToHtml } from "../text-format.js";
import { normalizeServiceBaseUrl } from "../url-policy.js";
import {
  IntegrationProviderError,
  type IntegrationProvider,
  type IntegrationSink,
  type ProviderContext,
  type SinkIssue,
  type WebhookVerification,
} from "../types.js";
import { planeClient, type PlaneState, type PlaneWorkItem } from "./plane-client.js";

/**
 * Plane: two-way sync between one Plane project and one Paperclip project.
 *
 * - Inbound (Plane webhook v2): work item created/updated → task created/updated;
 *   work item comment created → task comment.
 * - Outbound (task activity): task created/updated → work item created/updated;
 *   task comment → work item comment.
 * - Echo prevention: links store Plane's `updated_at` (remote version) and a fingerprint
 *   of the task's synced fields (local version). Changes Paperclip made itself are skipped
 *   in both directions, and Paperclip writes carry `external_source: "paperclip"`.
 *
 * Not synced: assignees from Plane (Plane sends user ids; there is no user mapping yet),
 * deletions and archives (a Plane delete leaves the task alone), labels, cycles, modules.
 */

export const PLANE_EXTERNAL_SOURCE = "paperclip";
const DEFAULT_BASE_URL = "https://api.plane.so";

export const planeConfigSchema = z.object({
  baseUrl: z.string().default(DEFAULT_BASE_URL).transform((value, ctx) => {
    try {
      return normalizeServiceBaseUrl(value);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid URL" });
      return z.NEVER;
    }
  }),
  workspaceSlug: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/, "Use the workspace slug from the Plane URL"),
  planeProjectId: z.string().uuid("Use the Plane project ID (a UUID)"),
}).strict();
export type PlaneConfig = z.infer<typeof planeConfigSchema>;

export const planeCredentialSchema = z.object({
  apiKey: z.string().trim().min(10).max(512),
}).strict();
export type PlaneCredential = z.infer<typeof planeCredentialSchema>;

const PLANE_GROUP_TO_STATUS: Record<string, string> = {
  backlog: "backlog",
  triage: "backlog",
  unstarted: "todo",
  started: "in_progress",
  completed: "done",
  cancelled: "cancelled",
};
const STATUS_TO_PLANE_GROUP: Record<string, string> = {
  backlog: "backlog",
  todo: "unstarted",
  in_progress: "started",
  in_review: "started",
  blocked: "started",
  done: "completed",
  cancelled: "cancelled",
};
const PLANE_PRIORITY_TO_LOCAL: Record<string, string | undefined> = { urgent: "critical", high: "high", medium: "medium", low: "low" };
const LOCAL_PRIORITY_TO_PLANE: Record<string, string> = { critical: "urgent", high: "high", medium: "medium", low: "low" };

function header(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] ?? null : value ?? null;
}

/** `workitem.updated`, also from the `WebhookScope.ScopeChoices.WORK_ITEM_UPDATED` form some payloads carry. */
export function normalizePlaneEvent(raw: string): string {
  const scoped = /ScopeChoices\.([A-Z_]+)$/.exec(raw);
  if (!scoped) return raw.trim().toLowerCase();
  const parts = scoped[1]!.toLowerCase().split("_");
  const action = parts.pop() ?? "";
  const entity = parts.join("_").replace(/^work_item/, "workitem").replace(/_comment$/, ".comment");
  return `${entity}.${action}`;
}

export function verifyPlaneSignature(rawBody: Buffer, signature: string, secret: string): boolean {
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const given = signature.trim().toLowerCase();
  if (given.length !== expected.length || !/^[0-9a-f]+$/.test(given)) return false;
  return timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(expected, "hex"));
}

function context(ctx: ProviderContext) {
  const config = planeConfigSchema.parse(ctx.integration.config);
  const apiKey = ctx.credential?.apiKey;
  if (!apiKey) throw new IntegrationProviderError("No Plane API key is stored for this connection", false);
  return { config, client: planeClient({ baseUrl: config.baseUrl, apiKey, fetchImpl: ctx.fetch, signal: ctx.signal }) };
}

async function stateLookup(ctx: ReturnType<typeof context>) {
  let states: PlaneState[] | null = null;
  const load = async () => (states ??= await ctx.client.states(ctx.config.workspaceSlug, ctx.config.planeProjectId));
  return {
    groupOf: async (stateId: string | null | undefined) => (stateId ? (await load()).find((state) => state.id === stateId)?.group ?? null : null),
    stateForStatus: async (status: string) => {
      const group = STATUS_TO_PLANE_GROUP[status];
      return group ? (await load()).find((state) => state.group === group)?.id ?? null : null;
    },
  };
}

function workItemUrl(config: PlaneConfig, item: PlaneWorkItem): string | null {
  if (!item.identifier) return null;
  const appBase = config.baseUrl === DEFAULT_BASE_URL ? "https://app.plane.so" : config.baseUrl;
  return `${appBase}/${config.workspaceSlug}/browse/${item.identifier}/`;
}

async function upsertWorkItem(ctx: ProviderContext, issue: SinkIssue, sink: IntegrationSink) {
  const plane = context(ctx);
  const fingerprint = sink.issueFingerprint(issue);
  const link = await sink.findLinkByLocal("issue", issue.id);
  if (link && link.localVersion === fingerprint) return { workItemId: link.remoteId, skipped: true };
  const states = await stateLookup(plane);
  const stateId = await states.stateForStatus(issue.status);
  const body: Record<string, unknown> = {
    name: issue.title.slice(0, 255),
    description_html: textToHtml(issue.description ?? ""),
    priority: LOCAL_PRIORITY_TO_PLANE[issue.priority] ?? "none",
    ...(stateId ? { state_id: stateId } : {}),
  };
  const item = link
    ? await plane.client.updateWorkItem(plane.config.workspaceSlug, plane.config.planeProjectId, link.remoteId, body)
    : await plane.client.createWorkItem(plane.config.workspaceSlug, plane.config.planeProjectId, {
      ...body,
      ...(issue.assigneeEmail ? { assignees: [issue.assigneeEmail] } : {}),
      external_source: PLANE_EXTERNAL_SOURCE,
      external_id: issue.id,
    });
  await sink.saveLink({
    localKind: "issue",
    localId: issue.id,
    remoteKind: "work_item",
    remoteId: item.id,
    remoteUrl: workItemUrl(plane.config, item),
    remoteVersion: item.updated_at ?? null,
    localVersion: fingerprint,
  });
  return { workItemId: item.id, skipped: false };
}

function isNewer(remote: string | null | undefined, known: string | null): boolean {
  if (!remote || !known) return true;
  const a = Date.parse(remote);
  const b = Date.parse(known);
  return Number.isNaN(a) || Number.isNaN(b) ? remote !== known : a > b;
}

export const planeProvider: IntegrationProvider<PlaneConfig, PlaneCredential> = {
  type: "plane",
  label: "Plane",
  requiresProject: true,
  configSchema: planeConfigSchema as unknown as z.ZodType<PlaneConfig>,
  credentialSchema: planeCredentialSchema,
  credentialDisplayField: "apiKey",

  async validate(ctx): Promise<IntegrationHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const plane = context(ctx);
      const me = await plane.client.me();
      const project = await plane.client.project(plane.config.workspaceSlug, plane.config.planeProjectId);
      return {
        ok: true,
        checkedAt,
        message: `Connected to Plane project ${project.name}`,
        details: { planeUser: me.display_name ?? me.email ?? me.id, project: project.name, identifier: project.identifier ?? null },
      };
    } catch (error) {
      return { ok: false, checkedAt, message: error instanceof Error ? error.message : "Plane check failed" };
    }
  },

  verifyWebhook({ rawBody, headers, secret }): WebhookVerification {
    if (!secret) return { ok: false, reason: "no_secret" };
    const signature = header(headers, "x-plane-signature");
    if (!signature) return { ok: false, reason: "missing_signature" };
    if (!verifyPlaneSignature(rawBody, signature, secret)) return { ok: false, reason: "bad_signature" };
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "malformed" };
      payload = parsed as Record<string, unknown>;
    } catch {
      return { ok: false, reason: "malformed" };
    }
    // event_id stays the same across Plane's retries; delivery_id changes per attempt.
    const eventId = typeof payload.event_id === "string" ? payload.event_id : null;
    const deliveryId = typeof payload.delivery_id === "string" ? payload.delivery_id : header(headers, "x-plane-delivery");
    const key = eventId ?? deliveryId;
    if (!key) return { ok: false, reason: "malformed" };
    const rawEvent = typeof payload.event === "string" ? payload.event : header(headers, "x-plane-event") ?? "unknown";
    return { ok: true, event: { idempotencyKey: key.slice(0, 200), providerEventId: eventId, eventType: normalizePlaneEvent(rawEvent).slice(0, 80), payload } };
  },

  async handleEvent(ctx, event, sink) {
    const plane = context(ctx);
    const data = (event.payload.data ?? {}) as Record<string, unknown>;
    if (event.eventType === "workitem.created" || event.eventType === "workitem.updated") {
      if (data.project_id !== plane.config.planeProjectId || typeof data.id !== "string") return "ignored";
      const link = await sink.findLinkByRemote("work_item", data.id);
      const remoteVersion = typeof data.updated_at === "string" ? data.updated_at : null;
      if (link && !isNewer(remoteVersion, link.remoteVersion)) return "ignored"; // Our own write, echoed back.
      const item: PlaneWorkItem = typeof data.description_html === "string"
        ? (data as unknown as PlaneWorkItem)
        : await plane.client.workItem(plane.config.workspaceSlug, plane.config.planeProjectId, data.id);
      const group = await (await stateLookup(plane)).groupOf(item.state_id ?? null);
      const status = group ? PLANE_GROUP_TO_STATUS[group] : undefined;
      const priority = item.priority ? PLANE_PRIORITY_TO_LOCAL[item.priority] : undefined;
      const fields = { title: (item.name || "Untitled work item").slice(0, 500), description: htmlToText(item.description_html) || null };
      const local = link
        ? await sink.updateIssue(link.localId, { ...fields, ...(status ? { status } : {}), ...(priority ? { priority } : {}) })
        : await sink.createIssue({ ...fields, status: status ?? "backlog", priority: priority ?? "medium", remoteKey: item.id });
      await sink.saveLink({
        localKind: "issue",
        localId: local.id,
        remoteKind: "work_item",
        remoteId: item.id,
        remoteUrl: workItemUrl(plane.config, item),
        remoteVersion: item.updated_at ?? remoteVersion,
        localVersion: sink.issueFingerprint(local),
      });
      return "processed";
    }
    if (event.eventType === "workitem.comment.created") {
      if (typeof data.id !== "string" || data.external_source === PLANE_EXTERNAL_SOURCE) return "ignored";
      if (await sink.findLinkByRemote("comment", data.id)) return "ignored";
      const workItemId = [data.work_item_id, data.issue_id, data.issue].find((value): value is string => typeof value === "string");
      const issueLink = workItemId ? await sink.findLinkByRemote("work_item", workItemId) : null;
      if (!issueLink) return "ignored";
      const body = htmlToText(typeof data.comment_html === "string" ? data.comment_html : null)
        || (typeof data.comment_stripped === "string" ? data.comment_stripped.trim() : "");
      if (!body) return "ignored";
      const comment = await sink.addComment(issueLink.localId, { body: `From Plane:\n\n${body}`, remoteKey: data.id });
      await sink.saveLink({ localKind: "comment", localId: comment.id, remoteKind: "comment", remoteId: data.id });
      return "processed";
    }
    return "ignored";
  },

  async send(ctx, message, sink) {
    if (message.kind === "issue.upsert") {
      const issue = await sink.readIssue(String(message.payload.issueId));
      if (!issue) return { skipped: true };
      const result = await upsertWorkItem(ctx, issue, sink);
      return { providerMessageId: result.workItemId, skipped: result.skipped };
    }
    if (message.kind === "comment.create") {
      const comment = await sink.readComment(String(message.payload.commentId));
      if (!comment || await sink.findLinkByLocal("comment", comment.id)) return { skipped: true };
      const issue = await sink.readIssue(comment.issueId);
      if (!issue) return { skipped: true };
      const { workItemId } = await upsertWorkItem(ctx, issue, sink);
      const plane = context(ctx);
      const created = await plane.client.createComment(plane.config.workspaceSlug, plane.config.planeProjectId, workItemId, {
        comment_html: textToHtml(`${comment.authorLabel}:\n\n${comment.body}`),
        external_source: PLANE_EXTERNAL_SOURCE,
        external_id: comment.id,
      });
      await sink.saveLink({ localKind: "comment", localId: comment.id, remoteKind: "comment", remoteId: created.id });
      return { providerMessageId: created.id };
    }
    throw new IntegrationProviderError(`Plane cannot send ${message.kind}`, false);
  },

  outboundForActivity(activity) {
    if (activity.entityType !== "issue") return null;
    if (activity.action === "issue.created" || activity.action === "issue.updated") {
      return { kind: "issue.upsert", payload: { issueId: activity.entityId }, issueId: activity.entityId };
    }
    if ((activity.action === "issue.comment_added" || activity.action === "issue.comment.created")
      && typeof activity.details?.commentId === "string") {
      return { kind: "comment.create", payload: { commentId: activity.details.commentId }, issueId: activity.entityId };
    }
    return null;
  },
};
