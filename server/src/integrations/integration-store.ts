import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, chatEndpoints, integrations, projects } from "@paperclipai/db";
import type { CreateIntegrationInput, IntegrationHealth, IntegrationSummary, UpdateIntegrationInput } from "@paperclipai/shared";
import { credentialLast4, decryptCredential, encryptCredential } from "../secrets/credential-envelope.js";
import { notFound, unprocessable } from "../errors.js";
import { integrationProvider } from "./registry.js";
import type { IntegrationProvider, IntegrationRecord, ProviderContext } from "./types.js";

/**
 * Integration rows: create, update, read for the API (never with secrets), and the
 * decrypted provider context for the delivery worker. Credentials and webhook secrets
 * are envelope-encrypted with AAD bound to the company and integration, so a blob
 * copied to another row does not decrypt.
 */

export type IntegrationRow = typeof integrations.$inferSelect;

export const credentialAad = (row: { companyId: string; id: string }) => `integration:${row.companyId}:${row.id}:credential`;
export const webhookSecretAad = (row: { companyId: string; id: string }) => `integration:${row.companyId}:${row.id}:webhook`;

export function integrationWebhookPath(id: string) {
  return `/api/integrations/${id}/webhook`;
}

export function toIntegrationSummary(row: IntegrationRow, publicBaseUrl: string | null): IntegrationSummary {
  const base = (publicBaseUrl ?? "").replace(/\/+$/, "");
  return {
    id: row.id,
    companyId: row.companyId,
    projectId: row.projectId,
    type: row.type as IntegrationSummary["type"],
    name: row.name,
    config: row.config,
    status: row.status as IntegrationSummary["status"],
    hasCredential: row.credentialCiphertext !== null,
    credentialLast4: row.credentialLast4,
    hasWebhookSecret: row.webhookSecretCiphertext !== null,
    webhookUrl: `${base}${integrationWebhookPath(row.id)}`,
    lastHealth: (row.lastHealth as IntegrationHealth | null) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function providerOrThrow(type: string): IntegrationProvider<any, any> {
  const provider = integrationProvider(type);
  if (!provider) throw unprocessable(`The ${type} integration is not available in this version`);
  return provider;
}

type SafeParser<T> = {
  safeParse: (value: unknown) =>
    | { success: true; data: T }
    | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };
};

function parseOrThrow<T>(schema: SafeParser<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const first = result.error.issues[0];
    throw unprocessable(`Invalid ${what}${first ? `: ${first.path.map(String).join(".") || "value"} ${first.message}` : ""}`);
  }
  return result.data;
}

function sealCredential(provider: IntegrationProvider<any, any>, row: { companyId: string; id: string }, raw: Record<string, string>) {
  const credential = parseOrThrow<Record<string, string>>(provider.credentialSchema as SafeParser<Record<string, string>>, raw, "credential");
  return {
    credentialCiphertext: encryptCredential(JSON.stringify(credential), credentialAad(row)) as unknown as Record<string, unknown>,
    credentialLast4: credentialLast4(String(credential[provider.credentialDisplayField] ?? "")) || null,
  };
}

function sealWebhookSecret(row: { companyId: string; id: string }, secret: string) {
  return encryptCredential(secret, webhookSecretAad(row)) as unknown as Record<string, unknown>;
}

/** Records a configuration names (handling agent, chat endpoint) must belong to the same company. */
async function assertConfigAgentInCompany(db: Db, companyId: string, config: Record<string, unknown>) {
  if (typeof config.agentId === "string") {
    const [agent] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, config.agentId), eq(agents.companyId, companyId)));
    if (!agent) throw unprocessable("The handling agent must be an agent in this company");
  }
  if (typeof config.chatEndpointId === "string") {
    const [endpoint] = await db.select({ id: chatEndpoints.id }).from(chatEndpoints)
      .where(and(eq(chatEndpoints.id, config.chatEndpointId), eq(chatEndpoints.companyId, companyId)));
    if (!endpoint) throw unprocessable("The chat endpoint must belong to this company");
  }
}

export async function createIntegration(db: Db, input: CreateIntegrationInput & { companyId: string; createdByUserId: string | null }) {
  const provider = providerOrThrow(input.type);
  const projectId = input.projectId ?? null;
  if (provider.requiresProject && !projectId) throw unprocessable(`${provider.label} connects to one project: choose the project`);
  if (projectId) {
    const [project] = await db.select({ id: projects.id }).from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.companyId, input.companyId)));
    if (!project) throw notFound("Project not found");
  }
  const config = parseOrThrow<Record<string, unknown>>(provider.configSchema as SafeParser<Record<string, unknown>>, input.config ?? {}, "configuration");
  await assertConfigAgentInCompany(db, input.companyId, config);
  const id = randomUUID();
  const keyRow = { companyId: input.companyId, id };
  const [row] = await db.insert(integrations).values({
    id,
    companyId: input.companyId,
    projectId,
    type: input.type,
    name: input.name,
    config,
    ...(input.credential ? sealCredential(provider, keyRow, input.credential) : {}),
    webhookSecretCiphertext: input.webhookSecret ? sealWebhookSecret(keyRow, input.webhookSecret) : null,
    createdByUserId: input.createdByUserId,
  }).returning();
  return row!;
}

export async function updateIntegration(db: Db, row: IntegrationRow, input: UpdateIntegrationInput) {
  const provider = providerOrThrow(row.type);
  const patch: Partial<typeof integrations.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) patch.name = input.name;
  if (input.config !== undefined) {
    patch.config = parseOrThrow<Record<string, unknown>>(provider.configSchema as SafeParser<Record<string, unknown>>, input.config, "configuration");
    await assertConfigAgentInCompany(db, row.companyId, patch.config);
  }
  if (input.credential !== undefined) Object.assign(patch, sealCredential(provider, row, input.credential));
  if (input.webhookSecret !== undefined) patch.webhookSecretCiphertext = input.webhookSecret ? sealWebhookSecret(row, input.webhookSecret) : null;
  if (input.status !== undefined) patch.status = input.status;
  const [updated] = await db.update(integrations).set(patch)
    .where(and(eq(integrations.id, row.id), eq(integrations.companyId, row.companyId))).returning();
  return updated!;
}

export async function recordIntegrationHealth(db: Db, row: IntegrationRow, health: IntegrationHealth) {
  await db.update(integrations).set({
    lastHealth: health as unknown as Record<string, unknown>,
    lastHealthAt: new Date(health.checkedAt),
    status: row.status === "paused" ? "paused" : health.ok ? "active" : "error",
    updatedAt: new Date(),
  }).where(eq(integrations.id, row.id));
}

export async function loadIntegration(db: Pick<Db, "select">, id: string): Promise<IntegrationRow | null> {
  const [row] = await db.select().from(integrations).where(eq(integrations.id, id));
  return row ?? null;
}

export function integrationRecord(row: IntegrationRow): IntegrationRecord {
  return { id: row.id, companyId: row.companyId, projectId: row.projectId, type: row.type as IntegrationRecord["type"], name: row.name, config: row.config };
}

export function decryptIntegrationCredential(row: IntegrationRow): Record<string, string> | null {
  if (!row.credentialCiphertext) return null;
  return JSON.parse(decryptCredential(row.credentialCiphertext, credentialAad(row))) as Record<string, string>;
}

export function decryptWebhookSecret(row: IntegrationRow): string | null {
  return row.webhookSecretCiphertext ? decryptCredential(row.webhookSecretCiphertext, webhookSecretAad(row)) : null;
}

export async function providerContext(
  db: Pick<Db, "select">,
  row: IntegrationRow,
  options: { fetchImpl: typeof fetch; publicBaseUrl: string | null; signal?: AbortSignal },
): Promise<ProviderContext> {
  let chatEndpoint: ProviderContext["chatEndpoint"];
  if (typeof row.config.chatEndpointId === "string") {
    const [endpoint] = await db.select({
      id: chatEndpoints.id, provider: chatEndpoints.provider, status: chatEndpoints.status,
      executionDefaults: chatEndpoints.executionDefaults, label: chatEndpoints.botDisplayName,
    }).from(chatEndpoints).where(and(eq(chatEndpoints.id, row.config.chatEndpointId), eq(chatEndpoints.companyId, row.companyId)));
    chatEndpoint = endpoint
      ? { id: endpoint.id, provider: endpoint.provider, status: endpoint.status, projectId: endpoint.executionDefaults?.projectId ?? null, label: endpoint.label }
      : null;
  }
  return {
    integration: integrationRecord(row),
    credential: decryptIntegrationCredential(row),
    webhookSecret: decryptWebhookSecret(row),
    webhookUrl: `${(options.publicBaseUrl ?? "").replace(/\/+$/, "")}${integrationWebhookPath(row.id)}`,
    state: row.state ?? {},
    chatEndpoint,
    fetch: options.fetchImpl,
    signal: options.signal,
  };
}
