import { useCompanyCapabilities } from "@/hooks/useCompanyCapabilities";
import { Link } from "@/lib/router";

/** "Reconnect GitLab" banner for the app shell; renders nothing when no action is needed. */
export function GitlabConnectionBanner() {
  const { capabilities } = useCompanyCapabilities();
  if (!capabilities?.gitlab.connectRequired && !capabilities?.gitlab.needsReconnect) return null;
  const reconnect = capabilities.gitlab.needsReconnect;
  return (
    <div role="status" className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-muted px-4 py-2 text-sm">
      <span>{reconnect
        ? "Your GitLab token stopped working. Agents working for you cannot use GitLab until you reconnect."
        : "Connect your GitLab account so agents can work on your projects as you."}</span>
      <Link to="/company/settings/security/gitlab" className="font-medium underline underline-offset-2">{reconnect ? "Reconnect GitLab" : "Connect GitLab"}</Link>
    </div>
  );
}
