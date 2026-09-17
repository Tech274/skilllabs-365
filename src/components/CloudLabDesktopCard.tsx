import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Loader2, Monitor } from "lucide-react";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";
import { idempotencyHeaders, resetIdempotency } from "@/lib/idempotency";
import { readFunctionError } from "@/lib/function-error";

interface Props {
  accessTemplateId: string;
  labTemplateId: string;
  /** Federated cloud console URL of the live session, opened inside the lab desktop. */
  consoleUrl?: string | null;
  disabled?: boolean;
}

/**
 * Launches the desktop lab attached to a cloud access template so the learner
 * works inside a real remote environment instead of only holding credentials.
 */
export function CloudLabDesktopCard({ accessTemplateId, labTemplateId, consoleUrl, disabled }: Props) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  const launch = async () => {
    setBusy(true);
    const scope = `provision:${labTemplateId}`;
    try {
      const { data, error } = await supabase.functions.invoke("provision-lab", {
        body: { lab_template_id: labTemplateId },
        headers: idempotencyHeaders(scope),
      });
      if (error || data?.error) throw new Error(await readFunctionError(error, data));

      const params = new URLSearchParams({ access_template_id: accessTemplateId });
      if (data.vm_id) params.set("vm_id", data.vm_id);
      if (consoleUrl) params.set("console_url", consoleUrl);
      if (data.status !== "running") params.set("await_ready", "1");
      navigate(`/labs/session/${labTemplateId}?${params.toString()}`);
    } catch (err) {
      resetIdempotency(scope);
      toast({
        title: "Could not open the lab desktop",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-primary/30 bg-primary/5 p-4 space-y-3">
      <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        <Monitor className="h-3.5 w-3.5" /> Lab environment
      </div>
      <p className="text-sm text-muted-foreground">
        Open the prepared lab desktop for this template. The cloud console and the step-by-step guide are
        available side by side inside the session.
      </p>
      <Button onClick={launch} disabled={busy || disabled} className="w-full" size="lg">
        {busy ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Monitor className="h-4 w-4 mr-2" />}
        Open lab desktop
      </Button>
    </div>
  );
}

export default CloudLabDesktopCard;
