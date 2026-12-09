import { useState } from "react";
import { AlertTriangle, RefreshCw, CheckCircle2, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import {
  VM_READINESS_AREA_LABEL,
  vmReadinessChecklist,
  vmReadinessSummary,
  type VmBindingBlockedPayload,
} from "@/lib/vm-lab-readiness";

interface Props {
  labTemplateId: string;
  payload: VmBindingBlockedPayload;
  /** Called with the fresh verdict after a re-check; `true` means unblocked. */
  onRecheck?: (ready: boolean, payload: VmBindingBlockedPayload | null) => void;
}

/**
 * Learner-facing "what my admin still has to do" checklist. Shown instead of a
 * raw provisioning error when the lab's provider binding is incomplete.
 */
export function VmLabReadinessNotice({ labTemplateId, payload, onRecheck }: Props) {
  const [checking, setChecking] = useState(false);
  const items = vmReadinessChecklist(payload.blockers);

  const recheck = async () => {
    setChecking(true);
    const { data } = await supabase.functions.invoke("vm-template-readiness", {
      body: { action: "evaluate", lab_template_id: labTemplateId },
    });
    setChecking(false);
    const result = data as { ready?: boolean; blockers?: VmBindingBlockedPayload["blockers"]; provider?: string } | null;
    if (!result) return;
    onRecheck?.(
      result.ready === true,
      result.ready === true
        ? null
        : { code: "VM_BINDING_BLOCKED", provider: result.provider, blockers: result.blockers ?? [] },
    );
  };

  return (
    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 space-y-2">
      <div className="flex items-start gap-2">
        <AlertTriangle className="h-4 w-4 text-amber-500 mt-0.5 shrink-0" />
        <div className="space-y-0.5">
          <p className="text-xs font-medium text-amber-600 dark:text-amber-400">
            This lab isn’t ready to launch yet
          </p>
          <p className="text-[11px] leading-tight text-muted-foreground">{vmReadinessSummary(items)}</p>
        </div>
      </div>

      <ul className="pl-6 space-y-1">
        {items.map((item) => (
          <li key={item.field} className="text-[11px] leading-tight">
            <div className="flex items-center gap-1.5">
              <Badge variant="outline" className="text-[9px] border-amber-500/40 text-amber-600 dark:text-amber-400">
                {VM_READINESS_AREA_LABEL[item.area]}
              </Badge>
              <span className="font-medium text-foreground">{item.label}</span>
            </div>
            <p className="text-muted-foreground">{item.detail}</p>
          </li>
        ))}
        {items.length === 0 && (
          <li className="text-[11px] text-muted-foreground flex items-center gap-1.5">
            <CheckCircle2 className="h-3 w-3 text-emerald-500" /> No outstanding items — try launching again.
          </li>
        )}
      </ul>

      <Button size="sm" variant="outline" className="h-7 gap-1.5 text-[11px]" onClick={recheck} disabled={checking}>
        {checking ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
        Check again
      </Button>
    </div>
  );
}
