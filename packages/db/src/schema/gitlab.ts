import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { authUsers } from "./auth.js";
import { companies } from "./companies.js";
import { projects } from "./projects.js";

/**
 * GitLab per-person access (docs/MULTITENANT_PLAN.md §5).
 *
 * - `gitlab_instances`: a GitLab server a company works with (gitlab.com or self-hosted).
 * - `user_gitlab_credentials`: one person's access token for one instance. The token is
 *   stored only as an envelope-encrypted blob (`credential_ciphertext`). The API returns
 *   `token_last4`, never the token. Agents use a person's token only while working for
 *   that person; nothing ever falls back to another person's token.
 * - `gitlab_project_links`: a GitLab project linked to a Paperclip project.
 * - `gitlab_webhook_deliveries`: verified inbound webhook deliveries, deduplicated by
 *   delivery ID (the integration framework in Phase 6 generalizes this ledger).
 */

export const gitlabInstances = pgTable(
  "gitlab_instances",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    baseUrl: text("base_url").notNull(),
    label: text("label").notNull(),
    status: text("status").notNull().default("active"),
    /** GitLab access sync (who may see which linked project): last run, next daily run, last error. */
    accessSyncedAt: timestamp("access_synced_at", { withTimezone: true }),
    nextAccessSyncAt: timestamp("next_access_sync_at", { withTimezone: true }),
    accessSyncError: text("access_sync_error"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    statusCheck: check("gitlab_instances_status_check", sql`${table.status} in ('active', 'disabled')`),
    companyBaseUrlUq: uniqueIndex("gitlab_instances_company_base_url_uq").on(table.companyId, table.baseUrl),
  }),
);

export const userGitlabCredentials = pgTable(
  "user_gitlab_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    gitlabInstanceId: uuid("gitlab_instance_id").notNull().references(() => gitlabInstances.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
    /** Envelope-encrypted token (server/src/secrets/credential-envelope.ts). Never returned by the API. */
    credentialCiphertext: jsonb("credential_ciphertext").$type<Record<string, unknown>>().notNull(),
    tokenKind: text("token_kind").notNull().default("personal"),
    tokenLast4: text("token_last4").notNull(),
    gitlabUserId: integer("gitlab_user_id"),
    gitlabUsername: text("gitlab_username"),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    status: text("status").notNull().default("active"),
    lastValidatedAt: timestamp("last_validated_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tokenKindCheck: check("user_gitlab_credentials_token_kind_check", sql`${table.tokenKind} in ('personal', 'project', 'group', 'oauth')`),
    statusCheck: check(
      "user_gitlab_credentials_status_check",
      sql`${table.status} in ('active', 'expired', 'revoked', 'invalid', 'insufficient')`,
    ),
    instanceUserUq: uniqueIndex("user_gitlab_credentials_instance_user_uq").on(table.gitlabInstanceId, table.userId),
    companyUserIdx: index("user_gitlab_credentials_company_user_idx").on(table.companyId, table.userId),
  }),
);

export const gitlabProjectLinks = pgTable(
  "gitlab_project_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    gitlabInstanceId: uuid("gitlab_instance_id").notNull().references(() => gitlabInstances.id, { onDelete: "cascade" }),
    gitlabProjectId: integer("gitlab_project_id").notNull(),
    pathWithNamespace: text("path_with_namespace").notNull(),
    webUrl: text("web_url").notNull(),
    httpUrlToRepo: text("http_url_to_repo"),
    defaultBranch: text("default_branch"),
    gitlabWebhookId: integer("gitlab_webhook_id"),
    /** Envelope-encrypted webhook signing key and secret token; verified on every delivery. */
    webhookSecretCiphertext: jsonb("webhook_secret_ciphertext").$type<Record<string, unknown>>(),
    linkedByUserId: text("linked_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    projectGitlabUq: uniqueIndex("gitlab_project_links_project_gitlab_uq").on(table.projectId, table.gitlabInstanceId, table.gitlabProjectId),
    companyInstanceIdx: index("gitlab_project_links_company_instance_idx").on(table.companyId, table.gitlabInstanceId),
  }),
);

export const gitlabWebhookDeliveries = pgTable(
  "gitlab_webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    linkId: uuid("link_id").notNull().references(() => gitlabProjectLinks.id, { onDelete: "cascade" }),
    deliveryId: text("delivery_id").notNull(),
    eventName: text("event_name").notNull(),
    verifiedBy: text("verified_by").notNull(),
    summary: jsonb("summary").$type<Record<string, unknown>>(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    verifiedByCheck: check("gitlab_webhook_deliveries_verified_by_check", sql`${table.verifiedBy} in ('signature', 'secret_token')`),
    linkDeliveryUq: uniqueIndex("gitlab_webhook_deliveries_link_delivery_uq").on(table.linkId, table.deliveryId),
    companyReceivedIdx: index("gitlab_webhook_deliveries_company_received_idx").on(table.companyId, table.receivedAt),
  }),
);

/**
 * A person the manager removed from a GitLab-linked project in Paperclip while they keep
 * GitLab access: the access sync must not add them back.
 */
export const gitlabAccessExclusions = pgTable(
  "gitlab_access_exclusions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    projectUserUq: uniqueIndex("gitlab_access_exclusions_project_user_uq").on(table.projectId, table.userId),
    companyIdx: index("gitlab_access_exclusions_company_idx").on(table.companyId),
  }),
);
