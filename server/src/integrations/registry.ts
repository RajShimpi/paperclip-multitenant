import type { IntegrationType } from "@paperclipai/shared";
import type { IntegrationProvider } from "./types.js";
import { planeProvider } from "./plane/plane-provider.js";
import { zammadProvider } from "./zammad/zammad-provider.js";
import { crispProvider } from "./crisp/crisp-provider.js";
import { msteamsProvider } from "./msteams/msteams-provider.js";
import { outlookProvider } from "./outlook/outlook-provider.js";
import { whatsappProvider } from "./whatsapp/whatsapp-provider.js";

/** Providers available in this build. */
const PROVIDERS = new Map<IntegrationType, IntegrationProvider<any, any>>([
  ["plane", planeProvider],
  ["zammad", zammadProvider],
  ["crisp", crispProvider],
  ["msteams", msteamsProvider],
  ["outlook", outlookProvider],
  ["whatsapp", whatsappProvider],
]);

export function integrationProvider(type: string): IntegrationProvider<any, any> | null {
  return PROVIDERS.get(type as IntegrationType) ?? null;
}

export function availableIntegrationProviders() {
  return [...PROVIDERS.values()].map((provider) => ({
    type: provider.type,
    label: provider.label,
    requiresProject: provider.requiresProject,
  }));
}

/** Test hook: register a fake provider. Returns an undo function. */
export function registerIntegrationProviderForTests(provider: IntegrationProvider<any, any>): () => void {
  const previous = PROVIDERS.get(provider.type);
  PROVIDERS.set(provider.type, provider);
  return () => {
    if (previous) PROVIDERS.set(provider.type, previous);
    else PROVIDERS.delete(provider.type);
  };
}
