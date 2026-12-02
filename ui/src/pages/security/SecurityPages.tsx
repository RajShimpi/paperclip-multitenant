import { useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, GitBranch, History, LockKeyhole, Wallet } from "lucide-react";
import { AUDIT_OUTCOMES } from "@paperclipai/shared";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useCompanyCapabilities } from "@/hooks/useCompanyCapabilities";
import { accessApi } from "@/api/access";
import { describeError } from "@/api/errors";
import { accountSecurityApi, multitenantApi, multitenantKeys, type AuditLogQuery } from "@/api/multitenant";
import { TwoFactorSetupPanel } from "@/components/security/TwoFactorSetupPanel";
import { GitlabAccessAdmin } from "@/components/security/GitlabAccessAdmin";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useNavigate } from "@/lib/router";

/**
 * Company "Security & access" pages (docs/MULTITENANT_PLAN.md §9). They hide controls a
 * person cannot use, but every action is enforced by the server.
 */

export function SecurityPageFrame({ icon: Icon, title, description, breadcrumb, children }: {
  icon: ComponentType<{ className?: string }>;
  title: string;
  description: string;
  breadcrumb: string;
  children: ReactNode;
}) {
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => {
    setBreadcrumbs([{ label: "Settings", href: "/company/settings" }, { label: breadcrumb }]);
  }, [setBreadcrumbs, breadcrumb]);
  return (
    <div className="min-w-0 max-w-4xl space-y-6">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Icon className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">{title}</h1>
        </div>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </div>
  );
}

export function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <Card className="flex flex-col gap-4 p-5">
      <div className="flex flex-col gap-1">
        <h2 className="text-sm font-semibold">{title}</h2>
        {description && <p className="text-sm text-muted-foreground">{description}</p>}
      </div>
      {children}
    </Card>
  );
}

export function ErrorLine({ error }: { error: string | null }) {
  return error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null;
}

export function NotAllowed({ what }: { what: string }) {
  return <p className="text-sm text-muted-foreground">You do not have access to {what}. Ask a company owner or admin.</p>;
}

function formatCents(cents: number) {
  return `$${(cents / 100).toFixed(2)}`;
}

// ── Account security ────────────────────────────────────────────────────────

export function AccountSecurityPage() {
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const revoke = useMutation({
    mutationFn: () => accountSecurityApi.revokeOtherSessions(),
    onError: (err) => setError(describeError(err).body),
  });
  const disable = useMutation({
    mutationFn: () => accountSecurityApi.disableTwoFactor(password),
    onSuccess: () => setPassword(""),
    onError: (err) => setError(describeError(err).body),
  });
  return (
    <SecurityPageFrame icon={LockKeyhole} title="Account security" breadcrumb="Account security"
      description="Your sign-in protection. Company owners and admins must use two-factor authentication.">
      <Section title="Two-factor authentication" description="Sign in with a code from an authenticator app in addition to your password.">
        <TwoFactorSetupPanel />
        <form
          className="flex flex-wrap items-end gap-3 border-t border-border pt-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (password && !disable.isPending) disable.mutate();
          }}
        >
          <div className="flex flex-col gap-1">
            <Label htmlFor="disable-2fa-password">Turn it off (owners and admins cannot keep working without it)</Label>
            <Input id="disable-2fa-password" type="password" placeholder="Password" value={password} onChange={(event) => setPassword(event.target.value)} />
          </div>
          <Button type="submit" variant="outline" disabled={!password || disable.isPending}>Turn off two-factor</Button>
          {disable.isSuccess && <span className="text-sm text-muted-foreground" role="status">Two-factor authentication is off.</span>}
        </form>
      </Section>
      <Section title="Signed-in devices" description="Sessions end after 12 hours without use, and 7 days after sign-in at the latest.">
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm">Sign out every other browser and device signed in to your account.</p>
          <Button variant="outline" disabled={revoke.isPending} onClick={() => revoke.mutate()}>
            {revoke.isSuccess ? "Other sessions signed out" : "Sign out other sessions"}
          </Button>
        </div>
      </Section>
      <ErrorLine error={error} />
    </SecurityPageFrame>
  );
}

// ── GitLab ──────────────────────────────────────────────────────────────────

function GitlabTokenForm({ companyId, instanceId, label }: { companyId: string; instanceId: string; label: string }) {
  const queryClient = useQueryClient();
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => multitenantApi.saveGitlabToken(companyId, instanceId, token.trim()),
    onSuccess: async () => {
      setToken("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: multitenantKeys.gitlabMe(companyId) });
      await queryClient.invalidateQueries({ queryKey: multitenantKeys.capabilities(companyId) });
    },
    onError: (err) => setError(describeError(err).body),
  });
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (token.trim() && !save.isPending) save.mutate();
      }}
    >
      <Label htmlFor={`gitlab-token-${instanceId}`}>Personal access token for {label}</Label>
      <div className="flex gap-2">
        <Input id={`gitlab-token-${instanceId}`} type="password" autoComplete="off" placeholder="glpat-…" value={token} onChange={(event) => setToken(event.target.value)} />
        <Button type="submit" disabled={save.isPending || !token.trim()}>{save.isPending ? "Checking…" : "Save token"}</Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Needs the <code className="font-mono">api</code> scope (or <code className="font-mono">read_api</code> and <code className="font-mono">write_repository</code>) and Developer access to your projects. Paperclip checks it with GitLab, encrypts it, and never shows it again.
      </p>
      <ErrorLine error={error} />
    </form>
  );
}

export function GitLabSettingsPage() {
  const { selectedCompanyId } = useCompany();
  const { capabilities } = useCompanyCapabilities();
  const queryClient = useQueryClient();
  const companyId = selectedCompanyId ?? "";
  const me = useQuery({
    queryKey: multitenantKeys.gitlabMe(companyId),
    queryFn: () => multitenantApi.gitlabMe(companyId),
    enabled: Boolean(companyId),
  });
  const [baseUrl, setBaseUrl] = useState("https://gitlab.com");
  const [adminToken, setAdminToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const connect = useMutation({
    mutationFn: () => multitenantApi.connectGitlabInstance(companyId, { baseUrl: baseUrl.trim(), token: adminToken.trim() }),
    onSuccess: async () => {
      setAdminToken("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: multitenantKeys.gitlabMe(companyId) });
    },
    onError: (err) => setError(describeError(err).body),
  });
  const remove = useMutation({
    mutationFn: (instanceId: string) => multitenantApi.removeGitlabToken(companyId, instanceId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: multitenantKeys.gitlabMe(companyId) }),
    onError: (err) => setError(describeError(err).body),
  });
  const recheck = useMutation({
    mutationFn: (instanceId: string) => multitenantApi.validateGitlabToken(companyId, instanceId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: multitenantKeys.gitlabMe(companyId) }),
    onError: (err) => setError(describeError(err).body),
  });

  return (
    <SecurityPageFrame icon={GitBranch} title="GitLab" breadcrumb="GitLab"
      description="Agents work in GitLab with the account and permissions of the person they work for, never with anyone else's token.">
      {(me.data?.instances ?? []).length === 0 && !me.isLoading && (
        <p className="text-sm text-muted-foreground">No GitLab instance is connected to this company yet.</p>
      )}
      {(me.data?.instances ?? []).map(({ instance, credential, required, needsReconnect }) => (
        <Section key={instance.id} title={instance.label} description={instance.baseUrl}>
          {credential ? (
            <div className="flex flex-wrap items-center gap-3">
              <Badge variant={credential.status === "active" ? "secondary" : "destructive"}>{credential.status}</Badge>
              <span className="font-mono text-sm">…{credential.tokenLast4 || "••••"}</span>
              {credential.gitlabUsername && <span className="text-sm text-muted-foreground">as {credential.gitlabUsername}</span>}
              {credential.expiresAt && <span className="text-sm text-muted-foreground">expires {new Date(credential.expiresAt).toLocaleDateString()}</span>}
              <div className="ml-auto flex gap-2">
                <Button variant="outline" size="sm" disabled={recheck.isPending} onClick={() => recheck.mutate(instance.id)}>Check again</Button>
                <Button variant="outline" size="sm" disabled={remove.isPending} onClick={() => remove.mutate(instance.id)}>Remove token</Button>
              </div>
            </div>
          ) : (
            <p className="text-sm">{required ? "Connect your GitLab account: your projects use this instance." : "You have not connected a token for this instance."}</p>
          )}
          {(needsReconnect || !credential) && <GitlabTokenForm companyId={companyId} instanceId={instance.id} label={instance.label} />}
          {capabilities?.can.manageIntegrations && <GitlabAccessAdmin companyId={companyId} instanceId={instance.id} />}
          {credential && !needsReconnect && (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground">Replace token</summary>
              <div className="pt-3"><GitlabTokenForm companyId={companyId} instanceId={instance.id} label={instance.label} /></div>
            </details>
          )}
        </Section>
      ))}
      {capabilities?.can.manageIntegrations && (
        <Section title="Connect a GitLab instance" description="Use your own access token. Paperclip checks it with GitLab, and it becomes your personal token for this instance.">
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (baseUrl.trim() && adminToken.trim() && !connect.isPending) connect.mutate();
            }}
          >
            <div className="flex flex-col gap-1">
              <Label htmlFor="gitlab-base-url">GitLab URL</Label>
              <Input id="gitlab-base-url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://gitlab.example.com" />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="gitlab-admin-token">Your access token</Label>
              <Input id="gitlab-admin-token" type="password" autoComplete="off" value={adminToken} onChange={(event) => setAdminToken(event.target.value)} />
            </div>
            <ErrorLine error={error} />
            <div className="flex justify-end">
              <Button type="submit" disabled={connect.isPending || !baseUrl.trim() || !adminToken.trim()}>{connect.isPending ? "Connecting…" : "Connect GitLab"}</Button>
            </div>
          </form>
        </Section>
      )}
    </SecurityPageFrame>
  );
}

// ── Audit log ───────────────────────────────────────────────────────────────

const AUDIT_ACTION_GROUPS = [
  { value: "", label: "All events" },
  { value: "auth.", label: "Sign-in and account" },
  { value: "member.", label: "Members and roles" },
  { value: "project_member.", label: "Project members" },
  { value: "invite.", label: "Invites" },
  { value: "credential.", label: "Credentials" },
  { value: "integration.", label: "Integrations" },
  { value: "agent.", label: "Agents" },
];

export function AuditLogPage() {
  const { selectedCompanyId } = useCompany();
  const { capabilities } = useCompanyCapabilities();
  const companyId = selectedCompanyId ?? "";
  const [filters, setFilters] = useState<AuditLogQuery>({ limit: 50 });
  const [cursors, setCursors] = useState<string[]>([]);
  const effective = useMemo(() => ({ ...filters, before: cursors[cursors.length - 1] }), [filters, cursors]);
  const logs = useQuery({
    queryKey: multitenantKeys.auditLogs(companyId, effective),
    queryFn: () => multitenantApi.auditLogs(companyId, effective),
    enabled: Boolean(companyId) && Boolean(capabilities?.can.viewAudit),
  });
  return (
    <SecurityPageFrame icon={History} title="Audit log" breadcrumb="Audit log"
      description="Who did what, when and from where: sign-ins, role changes, invites, credentials, integrations and agent stops.">
      {!capabilities?.can.viewAudit ? <NotAllowed what="the audit log" /> : (
        <>
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1">
              <Label>Events</Label>
              <Select value={filters.action ?? "all"} onValueChange={(value) => { setCursors([]); setFilters({ ...filters, action: value === "all" ? undefined : value }); }}>
                <SelectTrigger className="w-56"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {AUDIT_ACTION_GROUPS.map((group) => <SelectItem key={group.label} value={group.value || "all"}>{group.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <Label>Outcome</Label>
              <Select value={filters.outcome ?? "all"} onValueChange={(value) => { setCursors([]); setFilters({ ...filters, outcome: value === "all" ? undefined : value as AuditLogQuery["outcome"] }); }}>
                <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any outcome</SelectItem>
                  {AUDIT_OUTCOMES.map((outcome) => <SelectItem key={outcome} value={outcome}>{outcome}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          <Card className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr><th className="p-3">When</th><th className="p-3">Event</th><th className="p-3">Who</th><th className="p-3">Resource</th><th className="p-3">From</th><th className="p-3">Outcome</th></tr>
              </thead>
              <tbody>
                {(logs.data?.entries ?? []).map((entry) => (
                  <tr key={entry.id} className="border-t border-border align-top">
                    <td className="p-3 font-mono text-xs whitespace-nowrap">{new Date(entry.createdAt).toLocaleString()}</td>
                    <td className="p-3 font-mono text-xs">{entry.action}</td>
                    <td className="p-3 font-mono text-xs">{entry.actorUserId ?? entry.actorAgentId ?? entry.actorType}</td>
                    <td className="p-3 font-mono text-xs">{entry.resourceType ? `${entry.resourceType}:${entry.resourceId ?? ""}` : "—"}</td>
                    <td className="p-3 font-mono text-xs">{entry.ip ?? "—"}</td>
                    <td className="p-3"><Badge variant={entry.outcome === "success" ? "secondary" : "destructive"}>{entry.outcome}</Badge></td>
                  </tr>
                ))}
                {!logs.isLoading && (logs.data?.entries ?? []).length === 0 && (
                  <tr><td className="p-3 text-muted-foreground" colSpan={6}>No events match these filters.</td></tr>
                )}
              </tbody>
            </table>
          </Card>
          {logs.error && <ErrorLine error={describeError(logs.error).body} />}
          <div className="flex justify-between">
            <Button variant="outline" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>Newer</Button>
            <Button variant="outline" disabled={!logs.data?.nextCursor} onClick={() => logs.data?.nextCursor && setCursors([...cursors, logs.data.nextCursor])}>Older</Button>
          </div>
        </>
      )}
    </SecurityPageFrame>
  );
}

// ── Per-person spend limits ─────────────────────────────────────────────────

export function SpendLimitsPage() {
  const { selectedCompanyId } = useCompany();
  const { capabilities } = useCompanyCapabilities();
  const queryClient = useQueryClient();
  const companyId = selectedCompanyId ?? "";
  const canManage = Boolean(capabilities?.can.manageBudgets);
  const mine = useQuery({ queryKey: multitenantKeys.myBudget(companyId), queryFn: () => multitenantApi.myBudget(companyId), enabled: Boolean(companyId) });
  const all = useQuery({ queryKey: multitenantKeys.userBudgets(companyId), queryFn: () => multitenantApi.userBudgets(companyId), enabled: Boolean(companyId) && canManage });
  const directory = useQuery({ queryKey: ["multitenant", "directory", companyId], queryFn: () => accessApi.listUserDirectory(companyId), enabled: Boolean(companyId) && canManage });
  const names = new Map((directory.data?.users ?? []).map((entry) => [entry.principalId, entry.user?.name ?? entry.user?.email ?? entry.principalId]));
  const [userId, setUserId] = useState("");
  const [dollars, setDollars] = useState("");
  const [error, setError] = useState<string | null>(null);
  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: multitenantKeys.userBudgets(companyId) }),
    queryClient.invalidateQueries({ queryKey: multitenantKeys.myBudget(companyId) }),
  ]);
  const save = useMutation({
    mutationFn: () => multitenantApi.setUserBudget(companyId, userId, { monthlyCents: Math.round(Number(dollars) * 100), hardStopEnabled: true }),
    onSuccess: async () => { setDollars(""); setError(null); await refresh(); },
    onError: (err) => setError(describeError(err).body),
  });
  const remove = useMutation({
    mutationFn: (target: string) => multitenantApi.removeUserBudget(companyId, target),
    onSuccess: refresh,
    onError: (err) => setError(describeError(err).body),
  });
  return (
    <SecurityPageFrame icon={Wallet} title="Spend limits" breadcrumb="Spend limits"
      description="Monthly limits per person, on top of company, project and agent budgets. When a person reaches theirs, agents working for them do not start new work until next month.">
      <Section title="Your limit">
        {mine.data?.budget ? (
          <p className="text-sm">
            <span className="font-mono">{formatCents(mine.data.budget.spentCents)}</span> of <span className="font-mono">{formatCents(mine.data.budget.monthlyCents)}</span> this month
            {mine.data.budget.exceeded && <Badge className="ml-2" variant="destructive">limit reached</Badge>}
          </p>
        ) : <p className="text-sm text-muted-foreground">You have no personal spend limit.</p>}
      </Section>
      {canManage && (
        <Section title="Everyone's limits">
          <table className="w-full text-sm">
            <tbody>
              {(all.data?.budgets ?? []).map((budget) => (
                <tr key={budget.userId} className="border-t border-border first:border-t-0">
                  <td className="py-2">{names.get(budget.userId) ?? budget.userId}</td>
                  <td className="py-2 font-mono">{formatCents(budget.spentCents)} / {formatCents(budget.monthlyCents)}</td>
                  <td className="py-2">{budget.exceeded && <Badge variant="destructive">limit reached</Badge>}</td>
                  <td className="py-2 text-right"><Button variant="ghost" size="sm" onClick={() => remove.mutate(budget.userId)}>Remove limit</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <form
            className="flex flex-wrap items-end gap-3 border-t border-border pt-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (userId && Number(dollars) >= 0 && dollars !== "" && !save.isPending) save.mutate();
            }}
          >
            <div className="flex flex-col gap-1">
              <Label>Person</Label>
              <Select value={userId} onValueChange={setUserId}>
                <SelectTrigger className="w-56"><SelectValue placeholder="Choose a person" /></SelectTrigger>
                <SelectContent>
                  {(directory.data?.users ?? []).map((entry) => (
                    <SelectItem key={entry.principalId} value={entry.principalId}>{entry.user?.name ?? entry.user?.email ?? entry.principalId}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="limit-dollars">Monthly limit (USD)</Label>
              <Input id="limit-dollars" inputMode="decimal" className="w-32" value={dollars} onChange={(event) => setDollars(event.target.value)} />
            </div>
            <Button type="submit" disabled={save.isPending || !userId || dollars === ""}>Set limit</Button>
          </form>
          <ErrorLine error={error} />
        </Section>
      )}
    </SecurityPageFrame>
  );
}

// ── Notifications ───────────────────────────────────────────────────────────

export function NotificationsPage() {
  const { selectedCompanyId } = useCompany();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const companyId = selectedCompanyId ?? "";
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => setBreadcrumbs([{ label: "Notifications" }]), [setBreadcrumbs]);
  const list = useQuery({ queryKey: multitenantKeys.notifications(companyId), queryFn: () => multitenantApi.notifications(companyId), enabled: Boolean(companyId) });
  const markRead = useMutation({
    mutationFn: (id?: string) => multitenantApi.markNotificationsRead(companyId, id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: multitenantKeys.notifications(companyId) });
      await queryClient.invalidateQueries({ queryKey: multitenantKeys.capabilities(companyId) });
    },
  });
  return (
    <div className="min-w-0 max-w-3xl space-y-6">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Bell className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">Notifications</h1>
        </div>
        <Button variant="outline" size="sm" disabled={!list.data?.unreadCount || markRead.isPending} onClick={() => markRead.mutate(undefined)}>Mark all read</Button>
      </div>
      {list.error && <ErrorLine error={describeError(list.error).body} />}
      {!list.isLoading && (list.data?.notifications ?? []).length === 0 && (
        <p className="text-sm text-muted-foreground">Nothing needs your attention.</p>
      )}
      <div className="flex flex-col gap-2">
        {(list.data?.notifications ?? []).map((notification) => (
          <Card key={notification.id} className={`flex flex-col gap-1 p-4 ${notification.readAt ? "opacity-70" : ""}`}>
            <div className="flex items-start justify-between gap-3">
              <p className="text-sm font-medium">{notification.title}</p>
              <span className="font-mono text-xs text-muted-foreground whitespace-nowrap">{new Date(notification.createdAt).toLocaleString()}</span>
            </div>
            {notification.body && <p className="text-sm text-muted-foreground">{notification.body}</p>}
            <div className="flex gap-2 pt-1">
              {notification.actionUrl && (
                <Button size="sm" onClick={() => { markRead.mutate(notification.id); navigate(notification.actionUrl!); }}>Open</Button>
              )}
              {!notification.readAt && <Button size="sm" variant="ghost" onClick={() => markRead.mutate(notification.id)}>Mark read</Button>}
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
