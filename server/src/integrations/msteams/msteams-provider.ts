import { z } from "zod";
import type { IntegrationHealth } from "@paperclipai/shared";
import { IntegrationProviderError, type IntegrationProvider } from "../types.js";

/**
 * Microsoft Teams (decision Q8: reuse, do not rebuild).
 *
 * Teams messaging already exists as a chat channel (`chat-channels/microsoft-teams/`, Bot
 * Framework): its own webhook, signatures, conversations and replies. This integration only
 * registers an existing Teams chat endpoint in the integration framework, so it gets:
 * - project scoping: the endpoint's tasks must land in the integration's project;
 * - who may see and use it (integration permissions and project roles);
 * - a health check in Settings → Integrations.
 *
 * Messages never pass through the integration webhook or delivery queue: the chat channel
 * keeps its own transport and guarantees.
 */

export const msteamsConfigSchema = z.object({ chatEndpointId: z.string().uuid("Choose a Teams chat endpoint") }).strict();
export type MsteamsConfig = z.infer<typeof msteamsConfigSchema>;

export const msteamsProvider: IntegrationProvider<MsteamsConfig, Record<string, string>> = {
  type: "msteams",
  label: "Microsoft Teams",
  requiresProject: true,
  configSchema: msteamsConfigSchema as unknown as z.ZodType<MsteamsConfig>,
  credentialSchema: z.object({}).strict() as unknown as z.ZodType<Record<string, string>>,
  credentialDisplayField: "none",

  async validate(ctx): Promise<IntegrationHealth> {
    const checkedAt = new Date().toISOString();
    const endpoint = ctx.chatEndpoint;
    if (!endpoint) return { ok: false, checkedAt, message: "The Teams chat endpoint no longer exists in this company" };
    if (endpoint.provider !== "microsoft-teams") return { ok: false, checkedAt, message: "The chat endpoint is not a Microsoft Teams endpoint" };
    if (endpoint.projectId !== ctx.integration.projectId) {
      return { ok: false, checkedAt, message: "The Teams endpoint creates tasks in a different project. Set its default project to this integration's project." };
    }
    if (endpoint.status !== "active") return { ok: false, checkedAt, message: `The Teams endpoint is ${endpoint.status}` };
    return { ok: true, checkedAt, message: `Teams endpoint ${endpoint.label ?? endpoint.id} is active and scoped to this project` };
  },

  verifyWebhook: () => ({ ok: false, reason: "no_secret" }),
  async handleEvent() {
    return "ignored";
  },
  async send() {
    throw new IntegrationProviderError("Teams messages are sent by the Teams chat channel, not the integration queue", false);
  },
};
