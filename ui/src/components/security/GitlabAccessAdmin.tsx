import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { multitenantApi, multitenantKeys } from "@/api/multitenant";
import { describeError } from "@/api/errors";
import { useToastActions } from "@/context/ToastContext";
import { Button } from "@/components/ui/button";

/**
 * Manager tools for one GitLab instance (docs/integrations/gitlab.md, "Access from GitLab"):
 * import GitLab projects as Paperclip projects, and re-check everyone's access now. Who sees
 * which project then follows each person's own GitLab access.
 */
export function GitlabAccessAdmin({ companyId, instanceId }: { companyId: string; instanceId: string }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [importing, setImporting] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const instances = useQuery({ queryKey: multitenantKeys.gitlabInstances(companyId), queryFn: () => multitenantApi.gitlabInstances(companyId) });
  const instance = instances.data?.instances.find((row) => row.id === instanceId);
  const importable = useQuery({
    queryKey: ["multitenant", "gitlab-importable", instanceId],
    queryFn: () => multitenantApi.gitlabImportableProjects(companyId, instanceId),
    enabled: importing,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: multitenantKeys.gitlabInstances(companyId) });
    void queryClient.invalidateQueries({ queryKey: ["multitenant", "gitlab-importable", instanceId] });
    void queryClient.invalidateQueries({ predicate: (query) => JSON.stringify(query.queryKey).includes("projects") });
  };
  const sync = useMutation({
    mutationFn: () => multitenantApi.syncGitlabAccess(companyId, instanceId),
    onSuccess: (result) => {
      refresh();
      const added = result.people.reduce((sum, person) => sum + person.added, 0);
      const removed = result.people.reduce((sum, person) => sum + person.removed, 0);
      pushToast({ title: "GitLab access synced", body: result.error ?? `${result.people.length} people checked: ${added} access added, ${removed} removed.`, tone: result.error ? "warn" : "success" });
    },
    onError: (error) => pushToast({ title: "Couldn't sync GitLab access", body: describeError(error).body, tone: "error" }),
  });
  const doImport = useMutation({
    mutationFn: () => multitenantApi.importGitlabProjects(companyId, instanceId, [...selected]),
    onSuccess: (result) => {
      setSelected(new Set());
      refresh();
      pushToast({ title: `${result.imported.length} project${result.imported.length === 1 ? "" : "s"} imported`, body: `Access was synced for ${result.access.people} people.`, tone: "success" });
    },
    onError: (error) => pushToast({ title: "Couldn't import from GitLab", body: describeError(error).body, tone: "error" }),
  });
  const toggle = (id: number) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const available = (importable.data?.projects ?? []).filter((project) => !project.linkedProjectId);

  return (
    <div className="flex flex-col gap-3 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">Projects and access</span>
        <span className="text-xs text-muted-foreground">
          {instance?.accessSyncedAt ? `Access last synced ${new Date(instance.accessSyncedAt).toLocaleString()}` : "Access not synced yet"}
        </span>
        <div className="ml-auto flex gap-2">
          <Button variant="outline" size="sm" onClick={() => setImporting((open) => !open)}>{importing ? "Close import" : "Import projects"}</Button>
          <Button variant="outline" size="sm" disabled={sync.isPending} onClick={() => sync.mutate()}>{sync.isPending ? "Syncing…" : "Sync access now"}</Button>
        </div>
      </div>
      {instance?.accessSyncError ? <p role="alert" className="text-xs text-destructive">{instance.accessSyncError}</p> : null}
      <p className="text-xs text-muted-foreground">
        Each person sees the imported projects their own GitLab account can open: Maintainer or Owner gives Project admin, Developer gives Developer, other levels give Viewer. Access is re-checked when someone saves a token, when you sync, and daily.
      </p>
      {importing ? (
        <div className="flex flex-col gap-2">
          {importable.isLoading ? <p className="text-sm text-muted-foreground">Loading your GitLab projects…</p> : null}
          {importable.isError ? <p role="alert" className="text-sm text-destructive">{describeError(importable.error).body}</p> : null}
          <ul className="flex max-h-72 flex-col gap-1 overflow-y-auto">
            {(importable.data?.projects ?? []).map((project) => (
              <li key={project.id} className="flex items-center gap-2 text-sm">
                <input
                  id={`gitlab-import-${project.id}`}
                  type="checkbox"
                  disabled={Boolean(project.linkedProjectId)}
                  checked={selected.has(project.id) || Boolean(project.linkedProjectId)}
                  onChange={() => toggle(project.id)}
                />
                <label htmlFor={`gitlab-import-${project.id}`} className="min-w-0 flex-1 truncate">{project.pathWithNamespace}</label>
                {project.linkedProjectName ? <span className="text-xs text-muted-foreground">already in “{project.linkedProjectName}”</span> : null}
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-between gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={available.length === 0}
              onClick={() => setSelected(new Set(available.map((project) => project.id)))}>Select all new</Button>
            <Button size="sm" disabled={selected.size === 0 || doImport.isPending} onClick={() => doImport.mutate()}>
              {doImport.isPending ? "Importing…" : `Import ${selected.size || ""} project${selected.size === 1 ? "" : "s"}`}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
