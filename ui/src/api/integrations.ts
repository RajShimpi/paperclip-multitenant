import type { IntegrationDeadLetter, IntegrationHealth, IntegrationSummary, IntegrationType } from "@paperclipai/shared";
import { api } from "./client";

/** Integration framework API (server/src/routes/integrations.ts). Credentials are write-only. */

export type IntegrationProviderInfo = { type: IntegrationType; label: string; requiresProject: boolean };

export const integrationKeys = {
  list: (companyId: string) => ["integrations", "list", companyId] as const,
  providers: (companyId: string) => ["integrations", "providers", companyId] as const,
  deadLetters: (companyId: string) => ["integrations", "dead-letters", companyId] as const,
};

export const integrationsApi = {
  providers: (companyId: string) => api.get<{ providers: IntegrationProviderInfo[] }>(`/companies/${companyId}/integrations/providers`),
  list: (companyId: string) => api.get<{ integrations: IntegrationSummary[] }>(`/companies/${companyId}/integrations`),
  create: (companyId: string, input: {
    type: IntegrationType;
    name: string;
    projectId?: string | null;
    config: Record<string, unknown>;
    credential?: Record<string, string>;
    webhookSecret?: string;
  }) => api.post<{ integration: IntegrationSummary }>(`/companies/${companyId}/integrations`, input),
  update: (id: string, input: { name?: string; status?: "active" | "paused"; credential?: Record<string, string>; webhookSecret?: string | null; config?: Record<string, unknown> }) =>
    api.patch<{ integration: IntegrationSummary }>(`/integrations/${id}`, input),
  remove: (id: string) => api.delete<{ ok: true }>(`/integrations/${id}`),
  test: (id: string) => api.post<{ health: IntegrationHealth }>(`/integrations/${id}/test`, {}),
  deadLetters: (companyId: string) => api.get<{ items: IntegrationDeadLetter[] }>(`/companies/${companyId}/integrations/dead-letters`),
  retryDeadLetter: (companyId: string, item: Pick<IntegrationDeadLetter, "id" | "direction">) =>
    api.post<{ ok: true }>(`/companies/${companyId}/integrations/dead-letters/${item.direction}/${item.id}/retry`, {}),
  discardDeadLetter: (companyId: string, item: Pick<IntegrationDeadLetter, "id" | "direction">) =>
    api.post<{ ok: true }>(`/companies/${companyId}/integrations/dead-letters/${item.direction}/${item.id}/discard`, {}),
};
