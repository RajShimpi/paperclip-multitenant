/**
 * Settings that weaken tenant isolation (docs/MULTITENANT_PLAN.md §8). They exist for
 * migrations and debugging, and must stay unset in multi-tenant deployments.
 *
 * In authenticated deployments each one is logged as an error at startup. With
 * `PAPERCLIP_MULTITENANT_STRICT=true` the server refuses to start instead.
 */

export type IsolationWeakening = { setting: string; value: string; effect: string };

export function isolationWeakenings(env: NodeJS.ProcessEnv = process.env): IsolationWeakening[] {
  const found: IsolationWeakening[] = [];
  const value = (name: string) => env[name]?.trim().toLowerCase() ?? "";
  const privacy = value("PAPERCLIP_ISSUE_PRIVACY_MODE");
  if (privacy === "off" || privacy === "shadow") {
    found.push({ setting: "PAPERCLIP_ISSUE_PRIVACY_MODE", value: privacy, effect: "private tasks and project-scoped reads are not enforced" });
  }
  if (value("PAPERCLIP_RESPONSIBLE_USER_AUTHZ_MODE") === "shadow" || ["1", "true", "yes"].includes(value("PAPERCLIP_RESPONSIBLE_USER_AUTHZ_SHADOW"))) {
    found.push({ setting: "PAPERCLIP_RESPONSIBLE_USER_AUTHZ_MODE", value: "shadow", effect: "agents are not limited to what their responsible person may do" });
  }
  if (value("PAPERCLIP_RLS") === "off") {
    found.push({ setting: "PAPERCLIP_RLS", value: "off", effect: "database row-level security is not applied to tenant requests" });
  }
  if (value("PAPERCLIP_AUTH_REQUIRE_ADMIN_2FA") === "false") {
    found.push({ setting: "PAPERCLIP_AUTH_REQUIRE_ADMIN_2FA", value: "false", effect: "owners and admins can work without two-factor authentication" });
  }
  return found;
}

export function assertIsolationSettings(input: {
  deploymentMode: string;
  env?: NodeJS.ProcessEnv;
  log: { error: (fields: Record<string, unknown>, message: string) => void };
}) {
  if (input.deploymentMode !== "authenticated") return;
  const env = input.env ?? process.env;
  const weakenings = isolationWeakenings(env);
  if (weakenings.length === 0) return;
  for (const weakening of weakenings) {
    input.log.error({ ...weakening }, "tenant isolation is weakened by a setting");
  }
  if (env.PAPERCLIP_MULTITENANT_STRICT?.trim().toLowerCase() === "true") {
    throw new Error(`PAPERCLIP_MULTITENANT_STRICT=true refuses to start with: ${weakenings.map((w) => `${w.setting}=${w.value}`).join(", ")}`);
  }
}
