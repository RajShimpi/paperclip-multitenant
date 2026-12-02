import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per-project agent homes (docs/MULTITENANT_PLAN.md, Phase 9 decision 2).
 *
 * An agent's managed directory (AGENT_HOME: instructions and memory) is normally one
 * "shared" home. Runs that must not mix projects use a separate home per project instead.
 * Code that touches agent files runs inside a home scope; `resolveManagedInstructionsRoot`
 * and the durable file head (`agent_file_roots.home_key`) follow it. Outside any scope, or
 * with a null project, everything works on the shared home exactly as before.
 */
const scopes = new AsyncLocalStorage<{ projectId: string | null }>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function withAgentHomeScope<T>(projectId: string | null | undefined, operation: () => T): T {
  if (projectId && !UUID_RE.test(projectId)) throw new TypeError("An agent home project must be a UUID");
  return scopes.run({ projectId: projectId ?? null }, operation);
}

/** The project whose home is active, or null for the shared home. */
export function currentAgentHomeProjectId(): string | null {
  return scopes.getStore()?.projectId ?? null;
}

/** `agent_file_roots.home_key` of the active home ("" is the shared home). */
export function currentAgentHomeKey(): string {
  return currentAgentHomeProjectId() ?? "";
}
