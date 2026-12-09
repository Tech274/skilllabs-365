import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import { RESOURCE_LABEL, type AccessResourceType } from "@/lib/access-requests";
import { Loader2, Send } from "lucide-react";
import { toast } from "sonner";

interface RequestableResource {
  id: string;
  name: string;
  provider?: string | null;
  region?: string | null;
  resource_type: AccessResourceType;
}

/**
 * Learner-facing "Request Access" flow. The edge function is the source of
 * truth for what is still requestable (published, not entitled, no pending
 * request), so the dialog just renders what it returns.
 */
export function RequestAccessDialog({
  open,
  onOpenChange,
  only,
  onSubmitted,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  /** Restrict the picker to one resource kind (e.g. cloud access empty state). */
  only?: AccessResourceType;
  onSubmitted?: () => void;
}) {
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [resources, setResources] = useState<RequestableResource[]>([]);
  const [selected, setSelected] = useState("");
  const [reason, setReason] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase.functions.invoke("access-requests", { body: { action: "resources" } });
    setLoading(false);
    if (error) {
      toast.error("Could not load available resources");
      return;
    }
    const payload = (data ?? {}) as { vm_labs?: RequestableResource[]; cloud_access?: RequestableResource[] };
    const all = [
      ...(only === "cloud_access" ? [] : payload.vm_labs ?? []),
      ...(only === "vm_lab" ? [] : payload.cloud_access ?? []),
    ];
    setResources(all);
    setSelected("");
  }, [only]);

  useEffect(() => {
    if (open) load();
  }, [open, load]);

  const submit = async () => {
    const resource = resources.find((r) => `${r.resource_type}:${r.id}` === selected);
    if (!resource) return toast.error("Pick a resource to request");
    setSubmitting(true);
    const { error } = await supabase.functions.invoke("access-requests", {
      body: {
        action: "create",
        resource_type: resource.resource_type,
        resource_id: resource.id,
        reason: reason.trim() || null,
      },
    });
    setSubmitting(false);
    if (error) {
      toast.error("Request not submitted", { description: error.message });
      return;
    }
    toast.success("Request submitted", { description: "An administrator or your instructor will review it." });
    setReason("");
    onOpenChange(false);
    onSubmitted?.();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Request access</DialogTitle>
          <DialogDescription>
            Ask for access to a published {only ? RESOURCE_LABEL[only].toLowerCase() : "lab or cloud access template"}.
            You will be notified once it is reviewed.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="request-resource">Resource</Label>
            <Select value={selected} onValueChange={setSelected} disabled={loading || resources.length === 0}>
              <SelectTrigger id="request-resource">
                <SelectValue placeholder={loading ? "Loading…" : resources.length ? "Select a resource" : "Nothing left to request"} />
              </SelectTrigger>
              <SelectContent>
                {resources.map((r) => (
                  <SelectItem key={`${r.resource_type}:${r.id}`} value={`${r.resource_type}:${r.id}`}>
                    {r.name}
                    <span className="text-muted-foreground">
                      {" "}· {RESOURCE_LABEL[r.resource_type]}{r.provider ? ` · ${r.provider.toUpperCase()}` : ""}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="request-reason">Why do you need it? (optional)</Label>
            <Textarea
              id="request-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Preparing for the AZ-104 lab assessment this week."
              rows={3}
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={submit} disabled={submitting || !selected}>
            {submitting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Send className="h-4 w-4 mr-2" />}
            Submit request
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
