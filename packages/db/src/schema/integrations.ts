import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { INTEGRATION_TYPES } from "@paperclipai/shared";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { projects } from "./projects.js";

/**
 * Integration framework (docs/MULTITENANT_PLAN.md §7).
 *
 * - `integrations`: one connection to an external service, for a company or one project.
 *   Credentials and webhook secrets are envelope-encrypted blobs, never returned by the API.
 * - `integration_permissions`: who may use or manage a connection, beyond company admins.
 * - `integration_events`: verified inbound webhook events, deduplicated per connection by
 *   idempotency key, processed by the integration delivery worker with retries.
 * - `outbound_messages`: writes to the external service, retried and dead-lettered.
 * - `integration_links`: which local task or comment matches which remote record, used for
 *   two-way sync and to stop an update from echoing back and forth.
 */

const typeList = sql.raw(INTEGRATION_TYPES.map((type) => `'${type}'`).join(", "));

export const integrations = pgTable(
  "integrations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** Null: usable by every project the actor can reach. Set: this project only. */
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    name: text("name").notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    credentialCiphertext: jsonb("credential_ciphertext").$type<Record<string, unknown>>(),
    credentialLast4: text("credential_last4"),
    webhookSecretCiphertext: jsonb("webhook_secret_ciphertext").$type<Record<string, unknown>>(),
    status: text("status").notNull().default("active"),
    lastHealth: jsonb("last_health").$type<Record<string, unknown>>(),
    lastHealthAt: timestamp("last_health_at", { withTimezone: true }),
    /** Provider runtime state the framework keeps (for example a Graph subscription id and expiry). */
    state: jsonb("state").$type<Record<string, unknown>>().notNull().default({}),
    /** When the provider's upkeep is next due (for example renewing a subscription); null when none. */
    nextMaintenanceAt: timestamp("next_maintenance_at", { withTimezone: true }),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    typeCheck: check("integrations_type_check", sql`${table.type} in (${typeList})`),
    statusCheck: check("integrations_status_check", sql`${table.status} in ('active', 'paused', 'error', 'disconnected')`),
    companyIdx: index("integrations_company_idx").on(table.companyId, table.type),
    projectIdx: index("integrations_project_idx").on(table.projectId),
    maintenanceIdx: index("integrations_maintenance_idx").on(table.nextMaintenanceAt).where(sql`${table.nextMaintenanceAt} is not null`),
  }),
);

export const integrationPermissions = pgTable(
  "integration_permissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    integrationId: uuid("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    canUse: boolean("can_use").notNull().default(true),
    canManage: boolean("can_manage").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    subjectTypeCheck: check("integration_permissions_subject_type_check", sql`${table.subjectType} in ('user', 'agent', 'project_role')`),
    subjectUq: uniqueIndex("integration_permissions_subject_uq").on(table.integrationId, table.subjectType, table.subjectId),
    companyIdx: index("integration_permissions_company_idx").on(table.companyId),
  }),
);

export const integrationEvents = pgTable(
  "integration_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    integrationId: uuid("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
    providerEventId: text("provider_event_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    eventType: text("event_type").notNull(),
    signatureOk: boolean("signature_ok").notNull(),
    /** The verified payload with secret-looking fields removed. */
    payloadRedacted: jsonb("payload_redacted").$type<Record<string, unknown>>().notNull(),
    status: text("status").notNull().default("received"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    lastError: text("last_error"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (table) => ({
    statusCheck: check("integration_events_status_check", sql`${table.status} in ('received', 'processing', 'processed', 'ignored', 'failed', 'dead')`),
    idempotencyUq: uniqueIndex("integration_events_idempotency_uq").on(table.integrationId, table.idempotencyKey),
    pendingIdx: index("integration_events_pending_idx").on(table.nextAttemptAt).where(sql`${table.status} in ('received', 'failed')`),
    companyIdx: index("integration_events_company_idx").on(table.companyId, table.status, table.receivedAt),
  }),
);

export const outboundMessages = pgTable(
  "outbound_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    integrationId: uuid("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").references(() => issues.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    lastError: text("last_error"),
    providerMessageId: text("provider_message_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (table) => ({
    statusCheck: check("outbound_messages_status_check", sql`${table.status} in ('pending', 'sending', 'sent', 'failed', 'dead', 'discarded')`),
    idempotencyUq: uniqueIndex("outbound_messages_idempotency_uq").on(table.integrationId, table.idempotencyKey),
    pendingIdx: index("outbound_messages_pending_idx").on(table.nextAttemptAt).where(sql`${table.status} in ('pending', 'failed')`),
    companyIdx: index("outbound_messages_company_idx").on(table.companyId, table.status, table.createdAt),
  }),
);

export const integrationLinks = pgTable(
  "integration_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    integrationId: uuid("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    localKind: text("local_kind").notNull(),
    localId: uuid("local_id").notNull(),
    remoteKind: text("remote_kind").notNull(),
    remoteId: text("remote_id").notNull(),
    remoteUrl: text("remote_url"),
    /** The remote record's version (for example `updated_at`) last written or read by Paperclip. */
    remoteVersion: text("remote_version"),
    /** Fingerprint of the local content last synced, so a local change caused by sync does not echo back. */
    localVersion: text("local_version"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    localKindCheck: check("integration_links_local_kind_check", sql`${table.localKind} in ('issue', 'comment')`),
    localUq: uniqueIndex("integration_links_local_uq").on(table.integrationId, table.localKind, table.localId),
    remoteUq: uniqueIndex("integration_links_remote_uq").on(table.integrationId, table.remoteKind, table.remoteId),
    companyIdx: index("integration_links_company_idx").on(table.companyId),
  }),
);
