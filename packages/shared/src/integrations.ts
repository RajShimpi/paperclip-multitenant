import { z } from "zod";

/** Integration framework contracts (docs/MULTITENANT_PLAN.md §7). */

export const INTEGRATION_TYPES = ["plane", "zammad", "crisp", "msteams", "outlook", "whatsapp"] as const;
export type IntegrationType = (typeof INTEGRATION_TYPES)[number];

export const INTEGRATION_STATUSES = ["active", "paused", "error", "disconnected"] as const;
export type IntegrationStatus = (typeof INTEGRATION_STATUSES)[number];

export const INTEGRATION_EVENT_STATUSES = ["received", "processing", "processed", "ignored", "failed", "dead"] as const;
export type IntegrationEventStatus = (typeof INTEGRATION_EVENT_STATUSES)[number];

export const OUTBOUND_MESSAGE_STATUSES = ["pending", "sending", "sent", "failed", "dead", "discarded"] as const;
export type OutboundMessageStatus = (typeof OUTBOUND_MESSAGE_STATUSES)[number];

/** Delivery gives up after this many attempts and leaves the item for an admin to retry or discard. */
export const INTEGRATION_MAX_ATTEMPTS = 8;

export interface IntegrationHealth {
  ok: boolean;
  checkedAt: string;
  message: string;
  details?: Record<string, string | number | boolean | null>;
}

/** An integration as the API returns it. Credentials and webhook secrets are never included. */
export interface IntegrationSummary {
  id: string;
  companyId: string;
  projectId: string | null;
  type: IntegrationType;
  name: string;
  config: Record<string, unknown>;
  status: IntegrationStatus;
  hasCredential: boolean;
  credentialLast4: string | null;
  hasWebhookSecret: boolean;
  webhookUrl: string;
  lastHealth: IntegrationHealth | null;
  createdAt: string;
  updatedAt: string;
}

export interface IntegrationDeadLetter {
  id: string;
  direction: "inbound" | "outbound";
  integrationId: string;
  kind: string;
  status: string;
  attempts: number;
  lastError: string | null;
  createdAt: string;
}

const nameSchema = z.string().trim().min(1).max(120);

export const createIntegrationSchema = z.object({
  type: z.enum(INTEGRATION_TYPES),
  name: nameSchema,
  projectId: z.string().uuid().nullable().optional(),
  config: z.record(z.string(), z.unknown()).default({}),
  /** Provider-specific secret fields (API key, token…). Validated by the provider. */
  credential: z.record(z.string(), z.string().max(4096)).optional(),
  /** The secret the provider signs webhooks with. */
  webhookSecret: z.string().min(8).max(512).optional(),
}).strict();
export type CreateIntegrationInput = z.infer<typeof createIntegrationSchema>;

export const updateIntegrationSchema = z.object({
  name: nameSchema.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  credential: z.record(z.string(), z.string().max(4096)).optional(),
  webhookSecret: z.string().min(8).max(512).nullable().optional(),
  status: z.enum(["active", "paused"]).optional(),
}).strict();
export type UpdateIntegrationInput = z.infer<typeof updateIntegrationSchema>;

export const integrationPermissionSchema = z.object({
  subjectType: z.enum(["user", "agent", "project_role"]),
  subjectId: z.string().min(1).max(200),
  canUse: z.boolean().default(true),
  canManage: z.boolean().default(false),
}).strict();
export type IntegrationPermissionInput = z.infer<typeof integrationPermissionSchema>;

/**
 * Whether a task created by an integration is a customer conversation that can take a
 * public reply. Integration tasks carry `originId = "<integrationId>:<remote key>"`, and
 * conversation providers use these remote-key prefixes.
 */
export function isReplyableIntegrationOrigin(originKind: string | null | undefined, originId: string | null | undefined): boolean {
  return originKind === "integration" && typeof originId === "string" && /^[0-9a-f-]{36}:(ticket|session|whatsapp|mail):/i.test(originId);
}
