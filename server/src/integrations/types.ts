import type { z } from "zod";
import type { IntegrationHealth, IntegrationType } from "@paperclipai/shared";

/**
 * The contract between the integration framework and one provider (Plane, Zammad…).
 *
 * The framework owns company isolation, permissions, credential storage, webhook
 * ingress, retries and the dead-letter queue. A provider owns its protocol: payload
 * parsing, signatures, API calls. Providers never touch the database: they read and
 * change Paperclip only through the `IntegrationSink`, which enforces the
 * connection's company and project.
 */

export interface IntegrationRecord {
  id: string;
  companyId: string;
  projectId: string | null;
  type: IntegrationType;
  name: string;
  config: Record<string, unknown>;
}

export interface ProviderContext {
  integration: IntegrationRecord;
  /** Decrypted provider credential fields, or null when none is stored. */
  credential: Record<string, string> | null;
  /** Decrypted webhook secret (also Graph's clientState), or null. */
  webhookSecret: string | null;
  /** This integration's public webhook URL. */
  webhookUrl: string;
  /** Runtime state the provider's `maintain` returned last time. */
  state: Record<string, unknown>;
  /** The chat endpoint named by `config.chatEndpointId`, when there is one (Teams). */
  chatEndpoint?: { id: string; provider: string; status: string; projectId: string | null; label: string | null } | null;
  fetch: typeof fetch;
  signal?: AbortSignal;
}

/** A webhook whose signature checked out, normalized for the event ledger. */
export interface VerifiedWebhook {
  /** Stable across provider retries; deduplicates deliveries. */
  idempotencyKey: string;
  providerEventId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
}

export type WebhookVerification =
  | { ok: true; event: VerifiedWebhook }
  | { ok: false; reason: "missing_signature" | "bad_signature" | "no_secret" | "malformed" | "stale" };

export interface InboundEvent {
  eventType: string;
  payload: Record<string, unknown>;
}

export interface OutboundMessage {
  kind: string;
  payload: Record<string, unknown>;
  issueId: string | null;
}

/** Errors a provider raises. `retryable: false` sends the item straight to the dead-letter queue. */
export class IntegrationProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs: number | null = null,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "IntegrationProviderError";
  }
}

/** A local task as providers see it. */
export interface SinkIssue {
  id: string;
  identifier: string | null;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assigneeEmail: string | null;
}

export interface SinkComment {
  id: string;
  issueId: string;
  body: string;
  authorLabel: string;
}

export interface SinkLink {
  id: string;
  localKind: "issue" | "comment";
  localId: string;
  remoteKind: string;
  remoteId: string;
  remoteUrl: string | null;
  remoteVersion: string | null;
  localVersion: string | null;
}

/**
 * What a provider may do to Paperclip. Every call is limited to the connection's
 * company and, when set, its project. Changes are recorded as the integration
 * (`actorType: "system"`, `actorId: "integration:<id>"`), which is also how the
 * outbox recognises them and does not echo them back.
 */
export interface IntegrationSink {
  findLinkByRemote(remoteKind: string, remoteId: string): Promise<SinkLink | null>;
  findLinkByLocal(localKind: "issue" | "comment", localId: string): Promise<SinkLink | null>;
  saveLink(input: {
    localKind: "issue" | "comment";
    localId: string;
    remoteKind: string;
    remoteId: string;
    remoteUrl?: string | null;
    remoteVersion?: string | null;
    localVersion?: string | null;
  }): Promise<SinkLink>;
  readIssue(issueId: string): Promise<SinkIssue | null>;
  readComment(commentId: string): Promise<SinkComment | null>;
  /**
   * `untrusted`: the content comes from outside the company (a customer). The task gets the
   * low-trust review containment chat channels use, limited to the integration's agent.
   */
  createIssue(input: { title: string; description: string | null; status: string; priority?: string; remoteKey: string; untrusted?: boolean }): Promise<SinkIssue>;
  updateIssue(issueId: string, input: { title?: string; description?: string | null; status?: string; priority?: string }): Promise<SinkIssue>;
  /** `untrusted`: a customer's words; the comment is quarantined like other outside content. */
  addComment(issueId: string, input: { body: string; remoteKey: string; untrusted?: boolean }): Promise<SinkComment>;
  /** Ask for the provider's upkeep to run now (`recreate`: start over, for example a lost subscription). */
  requestMaintenance(options?: { recreate?: boolean }): Promise<void>;
  /** Fingerprint of an issue's synced fields, stored on the link to stop echoes. */
  issueFingerprint(issue: Pick<SinkIssue, "title" | "description" | "status" | "priority">): string;
}

export interface IntegrationProvider<Config = Record<string, unknown>, Credential = Record<string, string>> {
  type: IntegrationType;
  label: string;
  /** Whether a connection must be scoped to one Paperclip project (two-way task sync does). */
  requiresProject: boolean;
  configSchema: z.ZodType<Config>;
  credentialSchema: z.ZodType<Credential>;
  /** Which credential field to show the last four characters of. */
  credentialDisplayField: keyof Credential & string;
  validate(ctx: ProviderContext): Promise<IntegrationHealth>;
  verifyWebhook(input: {
    rawBody: Buffer;
    headers: Record<string, string | string[] | undefined>;
    query: Record<string, unknown>;
    secret: string | null;
    now: Date;
  }): WebhookVerification;
  /**
   * Answer a provider's endpoint check (Microsoft Graph `validationToken`, the WhatsApp
   * `hub.challenge` handshake) before any signature exists. Return null when the request
   * is not such a check.
   */
  handshake?(input: { method: string; query: Record<string, unknown>; secret: string | null; config: Record<string, unknown> }): { status: number; contentType: string; body: string } | null;
  /**
   * Upkeep with a real deadline (renewing a subscription before it expires). The framework
   * stores the returned state and calls again at `nextMaintenanceAt`; null means no upkeep.
   */
  maintain?(ctx: ProviderContext): Promise<{ state: Record<string, unknown>; nextMaintenanceAt: Date | null }>;
  /** Kinds of outbound message a person or agent may send explicitly (a customer reply). */
  replyKinds?: readonly string[];
  handleEvent(ctx: ProviderContext, event: InboundEvent, sink: IntegrationSink): Promise<"processed" | "ignored">;
  send(ctx: ProviderContext, message: OutboundMessage, sink: IntegrationSink): Promise<{ providerMessageId?: string | null; skipped?: boolean }>;
  /** Which outbound kinds this provider produces from local task activity. */
  outboundForActivity?(activity: {
    action: string;
    entityType: string;
    entityId: string;
    issueId: string | null;
    details: Record<string, unknown> | null;
  }): OutboundMessage | null;
}
