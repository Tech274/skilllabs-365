import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { cn } from "@/lib/utils";
import { CheckCircle2, CircleDashed, Loader2, RefreshCw, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { SessionHealthBadge, useSessionHealth } from "@/components/SessionHealthBadge";
import { SessionReportExport } from "@/components/SessionReportExport";

export type GuacStepStatus = "running" | "success" | "failed";

export interface GuacLaunchStep {
  id: string;
  label: string;
  status: GuacStepStatus;
  at: string;
  message?: string | null;
  attempt?: number;
}

interface SessionEventRow {
  id: string;
  created_at: string;
  event_type: string;
  event_data: Record<string, unknown> | null;
}

interface VmSnapshot {
  status: string;
  private_ip: string | null;
  region: string;
  updated_at: string;
}

const STATUS_META: Record<GuacStepStatus, { icon: typeof CheckCircle2; className: string }> = {
  running: { icon: Loader2, className: "text-primary animate-spin" },
  success: { icon: CheckCircle2, className: "text-primary" },
  failed: { icon: XCircle, className: "text-destructive" },
};

const VM_STATUS_STYLE: Record<string, string> = {
  running: "bg-success/10 text-success border-success/30",
  idle: "bg-success/10 text-success border-success/30",
  provisioning: "bg-warning/10 text-warning border-warning/30",
  starting: "bg-warning/10 text-warning border-warning/30",
  failed: "bg-destructive/10 text-destructive border-destructive/30",
};

interface Props {
  vmId?: string | null;
  sessionId?: string | null;
  labTemplateId?: string | null;
  steps: GuacLaunchStep[];
  className?: string;
  /** Called after the VM snapshot is refreshed, so the parent can retry. */
  onRetry?: () => void;
  retrying?: boolean;
  /** Show the "Export JSON / PDF" troubleshooting report actions. */
  showExport?: boolean;
}

export function GuacSessionTimeline({ vmId, sessionId, labTemplateId, steps, className, onRetry, retrying, showExport = true }: Props) {
  const [vm, setVm] = useState<VmSnapshot | null>(null);
  const [events, setEvents] = useState<SessionEventRow[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const health = useSessionHealth(vmId);

  const refreshVm = useCallback(async () => {
    if (!vmId) return;
    setRefreshing(true);
    const { data } = await supabase
      .from("virtual_machines")
      .select("status, private_ip, region, updated_at")
      .eq("id", vmId)
      .maybeSingle();
    if (data) setVm(data as VmSnapshot);
    setRefreshing(false);
  }, [vmId]);

  useEffect(() => { refreshVm(); }, [refreshVm]);

  useEffect(() => {
    if (!sessionId) { setEvents([]); return; }
    let active = true;
    const load = async () => {
      const { data } = await supabase
        .from("session_events")
        .select("id, created_at, event_type, event_data")
        .eq("session_id", sessionId)
        .order("created_at", { ascending: true })
        .limit(40);
      if (active && data) setEvents(data as SessionEventRow[]);
    };
    load();

    const channel = supabase
      .channel(`guac-session-events-${sessionId}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "session_events", filter: `session_id=eq.${sessionId}` },
        (payload) => {
          const row = payload.new as SessionEventRow;
          setEvents((prev) => (prev.some((e) => e.id === row.id) ? prev : [...prev, row]));
        },
      )
      .subscribe();

    return () => { active = false; supabase.removeChannel(channel); };
  }, [sessionId]);

  const lastError = [...steps].reverse().find((s) => s.status === "failed");

  return (
    <div className={cn("space-y-3 rounded-lg border border-border/60 bg-card/50 p-4 text-left", className)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Session launch activity</p>
        <div className="flex flex-wrap items-center gap-2">
          <SessionHealthBadge snapshot={health} hideWhenNone={false} />
          {vm && (
            <Badge variant="outline" className={cn("text-[10px] capitalize", VM_STATUS_STYLE[vm.status] ?? "")}>
              VM: {vm.status}
            </Badge>
          )}
          {showExport && (
            <SessionReportExport
              vmId={vmId}
              sessionId={sessionId}
              labTemplateId={labTemplateId}
              steps={steps}
              health={health}
            />
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 text-xs"
            disabled={refreshing || retrying}
            onClick={async () => { await refreshVm(); onRetry?.(); }}
          >
            {refreshing || retrying
              ? <Loader2 className="h-3 w-3 animate-spin" />
              : <RefreshCw className="h-3 w-3" />}
            {onRetry ? "Retry connection" : "Refresh status"}
          </Button>
        </div>
      </div>

      {vm && (
        <div className="grid grid-cols-3 gap-2 text-[11px]">
          {[
            ["IP", vm.private_ip ?? "—"],
            ["Region", vm.region],
            ["Updated", new Date(vm.updated_at).toLocaleTimeString()],
          ].map(([k, v]) => (
            <div key={k} className="rounded-md border border-border/50 bg-muted/30 px-2 py-1">
              <p className="text-muted-foreground">{k}</p>
              <p className="truncate font-mono text-foreground" title={v}>{v}</p>
            </div>
          ))}
        </div>
      )}

      {lastError?.message && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-2">
          <p className="text-[10px] font-medium uppercase tracking-wide text-destructive">Last backend error</p>
          <p className="break-words text-xs text-destructive">{lastError.message}</p>
        </div>
      )}

      {steps.length === 0 ? (
        <p className="text-xs text-muted-foreground">No launch steps recorded yet.</p>
      ) : (
        <ol className="space-y-2">
          {steps.map((step) => {
            const meta = STATUS_META[step.status] ?? { icon: CircleDashed, className: "text-muted-foreground" };
            const Icon = meta.icon;
            return (
              <li key={step.id} className="flex items-start gap-2 text-sm">
                <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", meta.className)} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium text-foreground">{step.label}</span>
                    {step.attempt && step.attempt > 1 && (
                      <span className="text-[10px] text-muted-foreground">attempt {step.attempt}</span>
                    )}
                    <span className="text-xs text-muted-foreground">
                      {new Date(step.at).toLocaleTimeString()}
                    </span>
                  </div>
                  {step.message && (
                    <p className={cn("break-words text-xs", step.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
                      {step.message}
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {events.length > 0 && (
        <div className="space-y-1 border-t border-border/50 pt-2">
          <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Gateway events</p>
          {events.map((e) => (
            <div key={e.id} className="flex items-baseline justify-between gap-2 text-[11px]">
              <span className="text-foreground">{e.event_type.replace(/_/g, " ")}</span>
              <span className="font-mono text-muted-foreground">{new Date(e.created_at).toLocaleTimeString()}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
