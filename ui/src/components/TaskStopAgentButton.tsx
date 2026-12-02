import { useMutation, useQueryClient } from "@tanstack/react-query";
import { OctagonX } from "lucide-react";
import { api } from "@/api/client";
import { describeError } from "@/api/errors";
import { useToastActions } from "@/context/ToastContext";
import { Button } from "@/components/ui/button";

/**
 * "Stop agent" on a task: stops any run in progress on this task and removes the agent from
 * it, so nothing restarts until someone assigns an agent again. Other tasks of the agent keep
 * working. The server checks that you may change the task.
 */
export function TaskStopAgentButton({ issueId, agentName }: { issueId: string; agentName: string | null }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const stop = useMutation({
    mutationFn: () => api.post<{ cancelledRunIds: string[]; unassigned: boolean }>(`/issues/${issueId}/stop-agent`, {}),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ predicate: (query) => JSON.stringify(query.queryKey).includes(issueId) || JSON.stringify(query.queryKey).includes("issues") });
      pushToast({
        title: "Agent stopped",
        body: `${result.cancelledRunIds.length ? `${result.cancelledRunIds.length} run${result.cancelledRunIds.length === 1 ? "" : "s"} stopped. ` : ""}The task has no agent now; assign one to continue.`,
        tone: "success",
      });
    },
    onError: (error) => pushToast({ title: "Couldn't stop the agent", body: describeError(error).body, tone: "error" }),
  });
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
      <span className="min-w-0 truncate text-sm text-muted-foreground">
        Assigned to <span className="font-medium text-foreground">{agentName ?? "an agent"}</span>
      </span>
      <Button
        variant="outline"
        size="sm"
        className="gap-1.5"
        disabled={stop.isPending}
        onClick={() => {
          if (window.confirm(`Stop ${agentName ?? "the agent"} on this task? Any run in progress is stopped and the agent is removed from the task.`)) stop.mutate();
        }}
      >
        <OctagonX className="h-3.5 w-3.5" aria-hidden="true" /> {stop.isPending ? "Stopping…" : "Stop agent"}
      </Button>
    </div>
  );
}
