import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Send } from "lucide-react";
import { describeError } from "@/api/errors";
import { api } from "@/api/client";
import { useToastActions } from "@/context/ToastContext";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

/**
 * Reply to the customer on a task that came from a support desk or chat (Zammad, Crisp…).
 * Ordinary comments stay internal (they go to the desk as internal notes); this box is the
 * only way to reach the customer, and the server checks both task and integration access.
 */
export function IntegrationReplyPanel({ issueId }: { issueId: string }) {
  const [open, setOpen] = useState(false);
  const [body, setBody] = useState("");
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const send = useMutation({
    mutationFn: () => api.post<{ commentId: string }>(`/issues/${issueId}/integration-replies`, { body: body.trim() }),
    onSuccess: () => {
      setBody("");
      setOpen(false);
      void queryClient.invalidateQueries({ predicate: (query) => JSON.stringify(query.queryKey).includes(issueId) });
      pushToast({ title: "Reply queued", body: "It is sent to the customer and recorded as a comment.", tone: "success" });
    },
    onError: (error) => pushToast({ title: "Couldn't send the reply", body: describeError(error).body, tone: "error" }),
  });
  if (!open) {
    return (
      <div className="flex justify-end">
        <Button variant="outline" size="sm" className="gap-1.5" onClick={() => setOpen(true)}>
          <Send className="h-3.5 w-3.5" aria-hidden="true" /> Reply to customer
        </Button>
      </div>
    );
  }
  return (
    <form
      className="flex flex-col gap-2 rounded-md border border-border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (body.trim() && !send.isPending) send.mutate();
      }}
    >
      <label htmlFor={`integration-reply-${issueId}`} className="text-sm font-medium">Reply to customer</label>
      <p className="text-xs text-muted-foreground">The customer sees exactly this text. Comments on this task stay internal.</p>
      <Textarea id={`integration-reply-${issueId}`} rows={4} value={body} onChange={(event) => setBody(event.target.value)} maxLength={10_000} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
        <Button type="submit" size="sm" disabled={!body.trim() || send.isPending}>{send.isPending ? "Sending…" : "Send reply"}</Button>
      </div>
    </form>
  );
}
