import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, GitBranch, Trash2 } from "lucide-react";
import type { Project } from "@paperclipai/shared";
import { multitenantApi, multitenantKeys } from "@/api/multitenant";
import { describeError } from "@/api/errors";
import { useToastActions } from "@/context/ToastContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/**
 * GitLab projects linked to this project. Agents working here clone and push only
 * these repositories, with the acting person's own token. Linking uses the
 * signed-in person's token to find the repository; the server decides who may link.
 */
export function ProjectGitlabLinks({ project }: { project: Project }) {
  const [open, setOpen] = useState(false);
  const [instanceId, setInstanceId] = useState("");
  const [search, setSearch] = useState("");
  const [submittedSearch, setSubmittedSearch] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const linksKey = multitenantKeys.gitlabLinks(project.id);

  const linksQuery = useQuery({ queryKey: linksKey, queryFn: () => multitenantApi.gitlabLinks(project.id), enabled: open });
  const instancesQuery = useQuery({
    queryKey: multitenantKeys.gitlabInstances(project.companyId),
    queryFn: () => multitenantApi.gitlabInstances(project.companyId),
    enabled: open,
  });
  const instances = instancesQuery.data?.instances ?? [];
  const activeInstanceId = instanceId || instances[0]?.id || "";
  const searchQuery = useQuery({
    queryKey: ["multitenant", "gitlab-project-search", activeInstanceId, submittedSearch],
    queryFn: () => multitenantApi.searchGitlabProjects(project.companyId, activeInstanceId, submittedSearch ?? ""),
    enabled: open && Boolean(activeInstanceId) && submittedSearch !== null,
    retry: false,
  });

  const link = useMutation({
    mutationFn: (gitlabProjectId: number) => multitenantApi.linkGitlabProject(project.id, { gitlabInstanceId: activeInstanceId, gitlabProjectId }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: linksKey });
      pushToast(result.webhook.created
        ? { title: "GitLab project linked", tone: "success" }
        : { title: "GitLab project linked without a webhook", body: result.webhook.error ?? "GitLab events will not reach Paperclip until a webhook is added.", tone: "warn" });
    },
    onError: (error) => pushToast({ title: "Couldn't link the GitLab project", body: describeError(error).body, tone: "error" }),
  });
  const unlink = useMutation({
    mutationFn: (linkId: string) => multitenantApi.unlinkGitlabProject(project.id, linkId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: linksKey });
      pushToast({ title: "GitLab project unlinked", tone: "success" });
    },
    onError: (error) => pushToast({ title: "Couldn't unlink the GitLab project", body: describeError(error).body, tone: "error" }),
  });

  const links = linksQuery.data?.links ?? [];
  const linkedIds = new Set(links.map((row) => `${row.gitlabInstanceId}:${row.gitlabProjectId}`));

  return (
    <>
      <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={() => setOpen(true)}>
        <GitBranch className="h-3.5 w-3.5" aria-hidden="true" /> GitLab repositories
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>GitLab repositories</DialogTitle>
            <DialogDescription>
              Agents in this project work only in these repositories, using the GitLab token of the person they act for.
            </DialogDescription>
          </DialogHeader>

          <section className="flex flex-col gap-2" aria-label="Linked repositories">
            {linksQuery.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
            {linksQuery.isError ? <p role="alert" className="text-sm text-destructive">{describeError(linksQuery.error).body}</p> : null}
            {!linksQuery.isLoading && links.length === 0 ? <p className="text-sm text-muted-foreground">No GitLab repository is linked yet.</p> : null}
            {links.map((row) => (
              <div key={row.id} className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
                <div className="min-w-0 flex-1">
                  <a className="flex items-center gap-1 truncate text-sm font-medium hover:underline" href={row.webUrl} target="_blank" rel="noreferrer">
                    {row.pathWithNamespace} <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                  </a>
                  <p className="text-(length:--text-micro) text-muted-foreground">
                    {row.defaultBranch ? `Default branch ${row.defaultBranch}` : "No default branch"} · {row.hasWebhook ? "Webhook active" : "No webhook"}
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Unlink ${row.pathWithNamespace}`}
                  disabled={unlink.isPending}
                  onClick={() => unlink.mutate(row.id)}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            ))}
          </section>

          <section className="flex flex-col gap-2 border-t border-border pt-3" aria-label="Link a repository">
            {instances.length === 0 && !instancesQuery.isLoading ? (
              <p className="text-sm text-muted-foreground">No GitLab instance is connected to this company. An admin connects one under Settings, GitLab.</p>
            ) : (
              <>
                <form
                  className="flex items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    setSubmittedSearch(search.trim());
                  }}
                >
                  {instances.length > 1 ? (
                    <NativeSelect aria-label="GitLab instance" className="w-40" value={activeInstanceId} onChange={(event) => setInstanceId(event.target.value)}>
                      {instances.map((instance) => <option key={instance.id} value={instance.id}>{instance.label}</option>)}
                    </NativeSelect>
                  ) : null}
                  <Input aria-label="Search GitLab projects" placeholder="Search your GitLab projects" value={search} onChange={(event) => setSearch(event.target.value)} />
                  <Button type="submit" size="sm" variant="outline" disabled={!activeInstanceId}>Search</Button>
                </form>
                {searchQuery.isFetching ? <p className="text-sm text-muted-foreground">Searching…</p> : null}
                {searchQuery.isError ? <p role="alert" className="text-sm text-destructive">{describeError(searchQuery.error).body}</p> : null}
                <ul className="flex max-h-56 flex-col gap-1 overflow-y-auto">
                  {(searchQuery.data?.projects ?? []).map((candidate) => {
                    const linked = linkedIds.has(`${activeInstanceId}:${candidate.id}`);
                    return (
                      <li key={candidate.id} className="flex items-center gap-2 text-sm">
                        <span className="min-w-0 flex-1 truncate">{candidate.pathWithNamespace}</span>
                        <Button size="sm" variant="outline" disabled={linked || link.isPending} onClick={() => link.mutate(candidate.id)}>
                          {linked ? "Linked" : "Link"}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </section>
        </DialogContent>
      </Dialog>
    </>
  );
}
