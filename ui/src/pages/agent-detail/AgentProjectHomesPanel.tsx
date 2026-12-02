import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { NativeSelect } from "@/components/ui/select";

/**
 * Read-only view of an agent's per-project homes (docs/MULTITENANT_PLAN.md, Phase 9 decision
 * 2). An agent that works in several projects keeps its memory separately for each project;
 * instructions stay shared and are edited above. Only projects you can read are listed.
 */
export function AgentProjectHomesPanel({ agentId, companyId }: { agentId: string; companyId: string }) {
  const homes = useQuery({ queryKey: ["agents", agentId, "project-homes"], queryFn: () => agentsApi.projectHomes(agentId, companyId) });
  const [projectId, setProjectId] = useState("");
  const [file, setFile] = useState<string | null>(null);
  const list = homes.data?.homes ?? [];
  const active = projectId || list[0]?.projectId || "";
  const bundle = useQuery({
    queryKey: ["agents", agentId, "project-home", active],
    queryFn: () => agentsApi.projectHomeBundle(agentId, active, companyId),
    enabled: Boolean(active),
  });
  const detail = useQuery({
    queryKey: ["agents", agentId, "project-home", active, "file", file],
    queryFn: () => agentsApi.projectHomeFile(agentId, active, file!, companyId),
    enabled: Boolean(active && file),
  });
  if (homes.isLoading || list.length === 0) return null;
  return (
    <section className="flex flex-col gap-2 rounded-md border border-border p-3" aria-label="Project homes">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Project homes</h3>
        <NativeSelect aria-label="Project" className="w-56" value={active} onChange={(event) => { setProjectId(event.target.value); setFile(null); }}>
          {list.map((home) => <option key={home.projectId} value={home.projectId}>{home.projectName}</option>)}
        </NativeSelect>
      </div>
      <p className="text-xs text-muted-foreground">
        This agent works in several projects, so it keeps a separate folder for each: files it writes while working in one project are not visible in another. Instructions are shared and copied in at each run.
      </p>
      {bundle.isError ? <p role="alert" className="text-xs text-destructive">{describeError(bundle.error).body}</p> : null}
      <ul className="flex flex-col gap-0.5 text-sm">
        {(bundle.data?.files ?? []).map((entry) => (
          <li key={entry.path}>
            <button type="button" className="text-left underline-offset-2 hover:underline" onClick={() => setFile(entry.path)}>
              {entry.path}
            </button>
            <span className="ml-2 text-xs text-muted-foreground">{entry.size} bytes</span>
          </li>
        ))}
      </ul>
      {file && detail.data ? (
        <pre className="max-h-80 overflow-auto rounded bg-muted p-2 font-mono text-xs whitespace-pre-wrap">{detail.data.binary ? "(binary file)" : detail.data.content}</pre>
      ) : null}
    </section>
  );
}
