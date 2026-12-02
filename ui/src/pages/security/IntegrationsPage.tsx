import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plug } from "lucide-react";
import type { IntegrationDeadLetter, IntegrationSummary, IntegrationType } from "@paperclipai/shared";
import { useCompany } from "@/context/CompanyContext";
import { useCompanyCapabilities } from "@/hooks/useCompanyCapabilities";
import { useToastActions } from "@/context/ToastContext";
import { describeError } from "@/api/errors";
import { integrationKeys, integrationsApi } from "@/api/integrations";
import { projectsApi } from "@/api/projects";
import { agentsApi } from "@/api/agents";
import { chatEndpointsApi } from "@/api/chatEndpoints";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/select";
import { ErrorLine, Section, SecurityPageFrame } from "./SecurityPages";

/**
 * Company integrations (docs/MULTITENANT_PLAN.md §7): connect a service, test it,
 * pause or remove it, and deal with deliveries that failed. Admins see every
 * integration; others see only the ones they may use, read-only.
 */

const STATUS_TONE: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  active: "default",
  paused: "secondary",
  error: "destructive",
  disconnected: "outline",
};

function IntegrationRow({ integration, canManage, projectName }: { integration: IntegrationSummary; canManage: boolean; projectName: string | null }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: integrationKeys.list(integration.companyId) });
  const test = useMutation({
    mutationFn: () => integrationsApi.test(integration.id),
    onSuccess: ({ health }) => {
      invalidate();
      pushToast({ title: health.ok ? "Connection works" : "Connection failed", body: health.message, tone: health.ok ? "success" : "error" });
    },
    onError: (error) => pushToast({ title: "Couldn't test the connection", body: describeError(error).body, tone: "error" }),
  });
  const toggle = useMutation({
    mutationFn: () => integrationsApi.update(integration.id, { status: integration.status === "paused" ? "active" : "paused" }),
    onSuccess: invalidate,
    onError: (error) => pushToast({ title: "Couldn't change the integration", body: describeError(error).body, tone: "error" }),
  });
  const remove = useMutation({
    mutationFn: () => integrationsApi.remove(integration.id),
    onSuccess: () => {
      invalidate();
      pushToast({ title: "Integration removed", tone: "success" });
    },
    onError: (error) => pushToast({ title: "Couldn't remove the integration", body: describeError(error).body, tone: "error" }),
  });
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{integration.name}</span>
        <Badge variant="outline">{integration.type}</Badge>
        <Badge variant={STATUS_TONE[integration.status] ?? "outline"}>{integration.status}</Badge>
        {projectName ? <span className="text-xs text-muted-foreground">Project: {projectName}</span> : null}
      </div>
      {integration.lastHealth ? (
        <p className="text-xs text-muted-foreground">
          {integration.lastHealth.ok ? "Last check passed" : "Last check failed"}: {integration.lastHealth.message}
        </p>
      ) : null}
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">Webhook URL (paste into the service, with the webhook secret)</span>
        <code className="break-all rounded bg-muted px-2 py-1 font-mono text-xs">{integration.webhookUrl}</code>
        <span className="text-xs text-muted-foreground">
          {integration.hasCredential ? `Key ending ${integration.credentialLast4 ?? "••••"}` : "No API key stored"} ·{" "}
          {integration.hasWebhookSecret ? "webhook secret stored" : "no webhook secret: incoming webhooks are refused"}
        </span>
      </div>
      {canManage ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={test.isPending} onClick={() => test.mutate()}>
            {test.isPending ? "Testing…" : "Test connection"}
          </Button>
          <Button size="sm" variant="outline" disabled={toggle.isPending} onClick={() => toggle.mutate()}>
            {integration.status === "paused" ? "Resume" : "Pause"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={remove.isPending}
            onClick={() => {
              if (window.confirm(`Remove ${integration.name}? Its sync history and links are deleted; tasks stay.`)) remove.mutate();
            }}
          >
            Remove
          </Button>
        </div>
      ) : null}
    </div>
  );
}

type FieldSpec = {
  key: string;
  label: string;
  target: "config" | "credential" | "secret" | "name";
  kind?: "text" | "password" | "select" | "checkbox" | "agent" | "teamsEndpoint";
  placeholder?: string;
  defaultValue?: string;
  options?: Array<{ value: string; label: string }>;
  required?: boolean;
};

type ProviderSpec = { type: IntegrationType; title: string; description: string; fields: FieldSpec[] };

/** Connection forms. The server validates every field again; these only shape the input. */
export const PROVIDER_FORMS: ProviderSpec[] = [
  {
    type: "plane",
    title: "Plane",
    description: "Two-way sync between one Plane project and one Paperclip project: work items and tasks, status, priority and comments. Create an API key under Plane profile settings, then a webhook (work items and comments) pointing to the URL shown after connecting.",
    fields: [
      { key: "name", label: "Name", target: "name", defaultValue: "Plane", required: true },
      { key: "baseUrl", label: "Plane API URL", target: "config", defaultValue: "https://api.plane.so", required: true },
      { key: "workspaceSlug", label: "Workspace slug", target: "config", placeholder: "acme", required: true },
      { key: "planeProjectId", label: "Plane project ID", target: "config", placeholder: "UUID from the project URL", required: true },
      { key: "apiKey", label: "API key", target: "credential", kind: "password", required: true },
      { key: "webhookSecret", label: "Webhook secret (from the Plane webhook)", target: "secret", kind: "password" },
    ],
  },
  {
    type: "zammad",
    title: "Zammad",
    description: "Support tickets become tasks. Customer messages are quarantined as outside content; task comments go to Zammad as internal notes; replies to the customer use the task's Reply to customer box. In Zammad, add a webhook with an HMAC signature token and a trigger that calls it.",
    fields: [
      { key: "name", label: "Name", target: "name", defaultValue: "Zammad", required: true },
      { key: "baseUrl", label: "Zammad URL", target: "config", placeholder: "https://support.example.com", required: true },
      { key: "accessToken", label: "Access token", target: "credential", kind: "password", required: true },
      { key: "webhookSecret", label: "HMAC signature token (from the Zammad webhook)", target: "secret", kind: "password", required: true },
      { key: "agentId", label: "Agent that handles tickets", target: "config", kind: "agent" },
      { key: "replyArticleType", label: "Replies are sent as", target: "config", kind: "select", defaultValue: "email", options: [{ value: "email", label: "Email to the customer" }, { value: "note", label: "Public note (portal only)" }] },
      { key: "closeTicketOnDone", label: "Close the ticket when the task is done", target: "config", kind: "checkbox" },
    ],
  },
  {
    type: "crisp",
    title: "Crisp",
    description: "Chat conversations become tasks. Visitor messages are quarantined as outside content; task comments go to Crisp as private notes; replies use the task's Reply to customer box. Use a plugin token and a plugin hook (signed). Website hooks are unsigned: append ?key=<secret> to their URL.",
    fields: [
      { key: "name", label: "Name", target: "name", defaultValue: "Crisp", required: true },
      { key: "websiteId", label: "Website ID", target: "config", required: true },
      { key: "identifier", label: "Plugin token identifier", target: "credential", required: true },
      { key: "key", label: "Plugin token key", target: "credential", kind: "password", required: true },
      { key: "webhookSecret", label: "Hook signing secret", target: "secret", kind: "password", required: true },
      { key: "hookMode", label: "Hook type", target: "config", kind: "select", defaultValue: "plugin", options: [{ value: "plugin", label: "Plugin hook (signed)" }, { value: "website", label: "Website hook (?key= in URL)" }] },
      { key: "agentId", label: "Agent that handles chats", target: "config", kind: "agent" },
      { key: "resolveOnDone", label: "Resolve the conversation when the task is done", target: "config", kind: "checkbox" },
    ],
  },
  {
    type: "whatsapp",
    title: "WhatsApp",
    description: "WhatsApp Cloud API conversations become tasks; messages are quarantined as outside content. Replies use the task's Reply to customer box: free text within 24 hours of the contact's last message, otherwise the approved template below. In Meta's app dashboard, set the webhook callback URL to the URL shown after connecting, with the verify token below, and subscribe to messages.",
    fields: [
      { key: "name", label: "Name", target: "name", defaultValue: "WhatsApp", required: true },
      { key: "phoneNumberId", label: "Phone number ID", target: "config", required: true },
      { key: "accessToken", label: "System user access token", target: "credential", kind: "password", required: true },
      { key: "webhookSecret", label: "App secret (signs webhooks)", target: "secret", kind: "password", required: true },
      { key: "verifyToken", label: "Verify token (any long random string, also entered in Meta)", target: "config", required: true },
      { key: "graphVersion", label: "Graph API version", target: "config", defaultValue: "v23.0" },
      { key: "templateName", label: "Template for replies after 24 hours (optional)", target: "config" },
      { key: "templateLanguage", label: "Template language", target: "config", defaultValue: "en_US" },
      { key: "agentId", label: "Agent that handles chats", target: "config", kind: "agent" },
    ],
  },
  {
    type: "outlook",
    title: "Outlook (Microsoft 365)",
    description: "Email threads to one shared mailbox become tasks; emails are quarantined as outside content. Replies use the task's Reply to customer box. Register an Entra app with the Mail.Read and Mail.Send application permissions, limited to this mailbox with Exchange RBAC for Applications. Paperclip creates and renews the Graph subscription itself.",
    fields: [
      { key: "name", label: "Name", target: "name", defaultValue: "Outlook", required: true },
      { key: "tenantId", label: "Directory (tenant) ID", target: "config", required: true },
      { key: "mailbox", label: "Mailbox address", target: "config", placeholder: "support@example.com", required: true },
      { key: "clientId", label: "Application (client) ID", target: "credential", required: true },
      { key: "clientSecret", label: "Client secret", target: "credential", kind: "password", required: true },
      { key: "webhookSecret", label: "Notification secret (random, at most 128 characters)", target: "secret", kind: "password", required: true },
      { key: "agentId", label: "Agent that handles email", target: "config", kind: "agent" },
    ],
  },
  {
    type: "msteams",
    title: "Microsoft Teams",
    description: "Registers an existing Teams chat endpoint, so it is scoped to one project and its access is managed here. Messaging still runs through the Teams chat channel. Set the endpoint's default project to the same project.",
    fields: [
      { key: "name", label: "Name", target: "name", defaultValue: "Teams", required: true },
      { key: "chatEndpointId", label: "Teams chat endpoint", target: "config", kind: "teamsEndpoint", required: true },
    ],
  },
];

function ConnectForm({ companyId, spec }: { companyId: string; spec: ProviderSpec }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const projects = useQuery({ queryKey: ["projects", companyId, "integration-picker"], queryFn: () => projectsApi.list(companyId) });
  const agentList = useQuery({
    queryKey: ["agents", companyId, "integration-picker"],
    queryFn: () => agentsApi.list(companyId),
    enabled: spec.fields.some((field) => field.kind === "agent"),
  });
  const teamsEndpoints = useQuery({
    queryKey: ["chat-endpoints", companyId, "integration-picker"],
    queryFn: () => chatEndpointsApi.list(companyId),
    enabled: spec.fields.some((field) => field.kind === "teamsEndpoint"),
  });
  const initial = () => Object.fromEntries(spec.fields.map((field) => [field.key, field.defaultValue ?? ""]));
  const [values, setValues] = useState<Record<string, string>>(initial);
  const [projectId, setProjectId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const setValue = (key: string, value: string) => setValues((current) => ({ ...current, [key]: value }));
  const connect = useMutation({
    mutationFn: () => {
      const config: Record<string, unknown> = {};
      const credential: Record<string, string> = {};
      let webhookSecret: string | undefined;
      for (const field of spec.fields) {
        const value = (values[field.key] ?? "").trim();
        if (field.target === "config") {
          if (field.kind === "checkbox") config[field.key] = value === "true";
          else if (value) config[field.key] = value;
        } else if (field.target === "credential" && value) credential[field.key] = value;
        else if (field.target === "secret" && value) webhookSecret = value;
      }
      return integrationsApi.create(companyId, {
        type: spec.type, name: (values.name ?? spec.title).trim(), projectId, config, credential,
        ...(webhookSecret ? { webhookSecret } : {}),
      });
    },
    onSuccess: () => {
      setError(null);
      setValues(initial());
      queryClient.invalidateQueries({ queryKey: integrationKeys.list(companyId) });
      pushToast({ title: `${spec.title} connected`, body: "Test the connection, then point the service's webhook at the URL shown.", tone: "success" });
    },
    onError: (err) => setError(describeError(err).body),
  });
  const ready = Boolean(projectId) && spec.fields.every((field) => !field.required || (values[field.key] ?? "").trim());
  return (
    <form
      className="grid gap-3 sm:grid-cols-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !connect.isPending) connect.mutate();
      }}
    >
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${spec.type}-project`}>Paperclip project</Label>
        <NativeSelect id={`${spec.type}-project`} value={projectId} onChange={(event) => setProjectId(event.target.value)}>
          <option value="">Choose a project</option>
          {(projects.data ?? []).map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </NativeSelect>
      </div>
      {spec.fields.map((field) => {
        const id = `${spec.type}-${field.key}`;
        if (field.kind === "checkbox") {
          return (
            <label key={field.key} htmlFor={id} className="flex items-center gap-2 text-sm sm:col-span-2">
              <input id={id} type="checkbox" checked={values[field.key] === "true"} onChange={(event) => setValue(field.key, event.target.checked ? "true" : "")} />
              {field.label}
            </label>
          );
        }
        return (
          <div key={field.key} className="flex flex-col gap-1">
            <Label htmlFor={id}>{field.label}</Label>
            {field.kind === "select" ? (
              <NativeSelect id={id} value={values[field.key]} onChange={(event) => setValue(field.key, event.target.value)}>
                {(field.options ?? []).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </NativeSelect>
            ) : field.kind === "teamsEndpoint" ? (
              <NativeSelect id={id} value={values[field.key]} onChange={(event) => setValue(field.key, event.target.value)}>
                <option value="">Choose a Teams endpoint</option>
                {(teamsEndpoints.data ?? []).filter((endpoint) => endpoint.provider === "microsoft-teams").map((endpoint) => (
                  <option key={endpoint.id} value={endpoint.id}>{endpoint.botLabel ?? endpoint.botUsername ?? endpoint.id}</option>
                ))}
              </NativeSelect>
            ) : field.kind === "agent" ? (
              <NativeSelect id={id} value={values[field.key]} onChange={(event) => setValue(field.key, event.target.value)}>
                <option value="">None: tasks stay unassigned</option>
                {(agentList.data ?? []).map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </NativeSelect>
            ) : (
              <Input
                id={id}
                type={field.kind === "password" ? "password" : "text"}
                autoComplete={field.kind === "password" ? "off" : undefined}
                placeholder={field.placeholder}
                value={values[field.key]}
                onChange={(event) => setValue(field.key, event.target.value)}
              />
            )}
          </div>
        );
      })}
      <div className="flex items-center justify-between gap-2 sm:col-span-2">
        <ErrorLine error={error} />
        <Button type="submit" disabled={!ready || connect.isPending}>{connect.isPending ? "Connecting…" : `Connect ${spec.title}`}</Button>
      </div>
    </form>
  );
}

function DeadLetters({ companyId, names }: { companyId: string; names: Map<string, string> }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const query = useQuery({ queryKey: integrationKeys.deadLetters(companyId), queryFn: () => integrationsApi.deadLetters(companyId) });
  const act = useMutation({
    mutationFn: ({ item, action }: { item: IntegrationDeadLetter; action: "retry" | "discard" }) =>
      action === "retry" ? integrationsApi.retryDeadLetter(companyId, item) : integrationsApi.discardDeadLetter(companyId, item),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: integrationKeys.deadLetters(companyId) }),
    onError: (error) => pushToast({ title: "Couldn't change the delivery", body: describeError(error).body, tone: "error" }),
  });
  const items = query.data?.items ?? [];
  if (query.isLoading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (items.length === 0) return <p className="text-sm text-muted-foreground">Nothing is waiting. Failed deliveries appear here after their retries run out.</p>;
  return (
    <ul className="flex flex-col gap-2">
      {items.map((item) => (
        <li key={`${item.direction}:${item.id}`} className="flex flex-wrap items-center gap-2 rounded-md border border-border p-2 text-sm">
          <Badge variant="outline">{item.direction === "inbound" ? "In" : "Out"}</Badge>
          <span className="font-medium">{names.get(item.integrationId) ?? "Integration"}</span>
          <span className="text-muted-foreground">{item.kind}</span>
          <Badge variant={item.status === "dead" ? "destructive" : "secondary"}>{item.status === "dead" ? `gave up after ${item.attempts}` : "held while paused"}</Badge>
          {item.lastError ? <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={item.lastError}>{item.lastError}</span> : <span className="flex-1" />}
          <Button size="sm" variant="outline" disabled={act.isPending} onClick={() => act.mutate({ item, action: "retry" })}>Retry</Button>
          <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ item, action: "discard" })}>Discard</Button>
        </li>
      ))}
    </ul>
  );
}

function ConnectSection({ companyId, available }: { companyId: string; available: string[] }) {
  const forms = PROVIDER_FORMS.filter((spec) => available.includes(spec.type));
  const [type, setType] = useState<string>("");
  const spec = forms.find((form) => form.type === (type || forms[0]?.type));
  if (!spec) return null;
  return (
    <Section title="Connect a service" description={spec.description}>
      <div className="flex flex-col gap-1 sm:w-64">
        <Label htmlFor="integration-type">Service</Label>
        <NativeSelect id="integration-type" value={spec.type} onChange={(event) => setType(event.target.value)}>
          {forms.map((form) => <option key={form.type} value={form.type}>{form.title}</option>)}
        </NativeSelect>
      </div>
      <ConnectForm key={spec.type} companyId={companyId} spec={spec} />
    </Section>
  );
}

export function IntegrationsPage() {
  const { selectedCompanyId } = useCompany();
  const { capabilities } = useCompanyCapabilities();
  const canManage = Boolean(capabilities?.can.manageIntegrations);
  const list = useQuery({
    queryKey: integrationKeys.list(selectedCompanyId ?? "none"),
    queryFn: () => integrationsApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });
  const projects = useQuery({
    queryKey: ["projects", selectedCompanyId, "integration-names"],
    queryFn: () => projectsApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });
  const providers = useQuery({
    queryKey: integrationKeys.providers(selectedCompanyId ?? "none"),
    queryFn: () => integrationsApi.providers(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });
  const projectNames = new Map((projects.data ?? []).map((project) => [project.id, project.name]));
  const integrations = list.data?.integrations ?? [];
  const names = new Map(integrations.map((integration) => [integration.id, integration.name]));
  if (!selectedCompanyId) return null;
  return (
    <SecurityPageFrame
      icon={Plug}
      title="Integrations"
      description="Connect project tools and support desks. Paperclip keeps each connection's key encrypted, verifies every webhook, and retries failed deliveries."
      breadcrumb="Integrations"
    >
      <Section title="Connected" description={canManage ? undefined : "Integrations you can use. An admin manages them."}>
        {list.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
        {list.isError ? <ErrorLine error={describeError(list.error).body} /> : null}
        {!list.isLoading && integrations.length === 0 ? <p className="text-sm text-muted-foreground">No integrations yet.</p> : null}
        {integrations.map((integration) => (
          <IntegrationRow
            key={integration.id}
            integration={integration}
            canManage={canManage}
            projectName={integration.projectId ? projectNames.get(integration.projectId) ?? null : null}
          />
        ))}
      </Section>
      {canManage ? (
        <>
          <ConnectSection companyId={selectedCompanyId} available={providers.data?.providers.map((provider) => provider.type) ?? []} />
          <Section title="Failed deliveries" description="Webhook events and outgoing updates that need a person.">
            <DeadLetters companyId={selectedCompanyId} names={names} />
          </Section>
        </>
      ) : null}
    </SecurityPageFrame>
  );
}
