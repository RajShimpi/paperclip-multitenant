import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AiManagedConnectionSummary, CreatePersonalAgent } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { aiConnectionsApi } from "@/api/ai-connections";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useNavigate } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { agentUrl } from "@/lib/utils";

const AGENT_TYPES = [
  { value: "claude_local", label: "Claude Code", provider: "anthropic" },
  { value: "codex_local", label: "Codex", provider: "openai" },
] as const;

type AgentType = (typeof AGENT_TYPES)[number]["value"];

function bindingFor(connection: AiManagedConnectionSummary): CreatePersonalAgent["aiConnection"] {
  return {
    provider: connection.provider,
    method: connection.method,
    mode: connection.ownership === "shared" ? "shared" : "delegated",
    connectionId: connection.id,
    grantId: connection.grantId,
  } as CreatePersonalAgent["aiConnection"];
}

/**
 * "Create my agent" for Members (decision of 2026-12-02). A short form instead of the full
 * agent setup: the agent always acts for the person who creates it, and only they and company
 * admins can see, run or change it. It uses an AI connection the person may already use.
 */
export function PersonalAgentDialog({ companyId, onClose }: { companyId: string; onClose: () => void }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [adapterType, setAdapterType] = useState<AgentType>("claude_local");
  const [connectionKey, setConnectionKey] = useState("");
  const [capabilities, setCapabilities] = useState("");
  const [addingKey, setAddingKey] = useState(false);
  const [apiKey, setApiKey] = useState("");

  const connections = useQuery({
    queryKey: ["ai-connections", companyId],
    queryFn: () => aiConnectionsApi.list(companyId),
  });
  const provider = AGENT_TYPES.find((type) => type.value === adapterType)!.provider;
  const usable = useMemo(() => (connections.data?.connections ?? []).filter((connection) =>
    connection.provider === provider && connection.status === "connected"
    && (connection.ownership === "shared" || connection.ownerUserId === connections.data?.currentUserId)), [connections.data, provider]);
  const selected = usable.find((connection) => `${connection.id}:${connection.grantId}` === connectionKey) ?? usable[0] ?? null;

  const create = useMutation({
    mutationFn: () => agentsApi.createPersonal(companyId, {
      name: name.trim(),
      adapterType,
      aiConnection: bindingFor(selected!),
      ...(capabilities.trim() ? { capabilities: capabilities.trim() } : {}),
    }),
    onSuccess: async (agent) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
      onClose();
      navigate(agentUrl(agent));
    },
  });

  // A Member adds their own API key here; it is personal (only their agents can use it).
  const saveKey = useMutation({
    mutationFn: () => aiConnectionsApi.create(companyId, {
      provider, method: "api_key", ownership: "personal",
      name: provider === "anthropic" ? "My Claude key" : "My OpenAI key",
      apiKey: apiKey.trim(), agentIds: [], allAgents: false,
    }),
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: ["ai-connections", companyId] });
      setConnectionKey(`${saved.connectionId}:${saved.grantId}`);
      setApiKey("");
      setAddingKey(false);
    },
  });

  const canSubmit = name.trim().length > 0 && selected !== null && !create.isPending;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent aria-describedby="personal-agent-help">
        <DialogTitle>Create my agent</DialogTitle>
        <p id="personal-agent-help" className="text-sm text-muted-foreground">
          This agent works for you. It uses your access, including your GitLab token, and only you
          and company admins can see it, run it or give it tasks.
        </p>
        <form
          className="space-y-4"
          onSubmit={(event) => { event.preventDefault(); if (canSubmit) create.mutate(); }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="personal-agent-name">Name</Label>
            <Input id="personal-agent-name" value={name} maxLength={80} autoFocus
              placeholder="e.g. My coding helper" onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="personal-agent-type">Agent type</Label>
            <NativeSelect id="personal-agent-type" value={adapterType}
              onChange={(event) => { setAdapterType(event.target.value as AgentType); setConnectionKey(""); setAddingKey(false); setApiKey(""); }}>
              {AGENT_TYPES.map((type) => <option key={type.value} value={type.value}>{type.label}</option>)}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="personal-agent-connection">AI connection</Label>
            {connections.isLoading ? (
              <p className="text-sm text-muted-foreground">Loading connections…</p>
            ) : usable.length === 0 && !addingKey ? (
              <p className="text-sm text-muted-foreground">
                No {provider === "anthropic" ? "Claude" : "OpenAI"} connection is available to you yet. Ask a company
                admin to share one with all agents, or{" "}
                <button type="button" className="underline" onClick={() => setAddingKey(true)}>add your own API key</button>.
              </p>
            ) : usable.length === 0 ? null : (
              <NativeSelect id="personal-agent-connection" value={selected ? `${selected.id}:${selected.grantId}` : ""}
                onChange={(event) => setConnectionKey(event.target.value)}>
                {usable.map((connection) => (
                  <option key={`${connection.id}:${connection.grantId}`} value={`${connection.id}:${connection.grantId}`}>
                    {connection.name}{connection.ownership === "shared" ? " (shared by the company)" : " (my account)"}
                  </option>
                ))}
              </NativeSelect>
            )}
            {addingKey ? (
              <div className="space-y-2 rounded-md border border-border p-3">
                <Label htmlFor="personal-agent-api-key">
                  Your {provider === "anthropic" ? "Anthropic (Claude)" : "OpenAI"} API key
                </Label>
                <Input id="personal-agent-api-key" type="password" autoComplete="off" value={apiKey}
                  placeholder={provider === "anthropic" ? "sk-ant-…" : "sk-…"} onChange={(event) => setApiKey(event.target.value)} />
                <p className="text-xs text-muted-foreground">
                  Saved encrypted, only for your own agents. Paperclip checks it with the provider before saving.
                </p>
                {saveKey.error ? (
                  <p role="alert" className="text-xs text-destructive">
                    {saveKey.error instanceof Error ? saveKey.error.message : "Couldn't save the key."}
                  </p>
                ) : null}
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => { setAddingKey(false); setApiKey(""); }}>Cancel</Button>
                  <Button type="button" size="sm" disabled={!apiKey.trim() || saveKey.isPending} onClick={() => saveKey.mutate()}>
                    {saveKey.isPending ? "Checking…" : "Save key"}
                  </Button>
                </div>
              </div>
            ) : usable.length > 0 ? (
              <button type="button" className="text-xs underline text-muted-foreground" onClick={() => setAddingKey(true)}>
                Use my own API key instead
              </button>
            ) : null}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="personal-agent-capabilities">What it should do (optional)</Label>
            <Textarea id="personal-agent-capabilities" value={capabilities} maxLength={2000} rows={3}
              placeholder="e.g. Fixes bugs and writes tests in my projects"
              onChange={(event) => setCapabilities(event.target.value)} />
          </div>
          {create.error ? (
            <p role="alert" className="text-sm text-destructive">
              {create.error instanceof Error ? create.error.message : "Couldn't create the agent."}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!canSubmit}>{create.isPending ? "Creating…" : "Create agent"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
