import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { CheckCircle2, Network, ShieldCheck, UserRound, XCircle } from "lucide-react";

/**
 * Latest Azure preflight results (subscription state, resolved subnet, RBAC /
 * NSG checks) plus the subnet auto-discovery/creation audit trail for a lab VM.
 * Everything is derived from public.provisioning_events, so each entry carries
 * its own timestamp and correlation id.
 */
interface Props {
  vmId?: string | null;
  correlationId?: string | null;
  className?: string;
}

interface EventRow {
  id: string;
  created_at: string;
  correlation_id: string;
  user_id: string | null;
  step: string;
  status: "running" | "success" | "failed" | "skipped";
  message: string | null;
  detail: Record<string, unknown> | null;
}

const CHECK_STEPS = ["preflight", "subnet-resolve", "subnet-policy", "credential-check", "resource-group", "dry-run"];

const STEP_LABELS: Record<string, string> = {
  preflight: "Subscription state",
  "subnet-resolve": "Subnet resolution",
  "subnet-policy": "Subnet NSG / routing",
  "credential-check": "Credentials",
  "resource-group": "Resource group",
  "dry-run": "Dry run",
};

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

export function AzurePreflightPanel({ vmId, correlationId, className }: Props) {
  const [events, setEvents] = useState<EventRow[]>([]);
  const [actors, setActors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!vmId && !correlationId) return;
    let active = true;

    (async () => {
      let query = supabase
        .from("provisioning_events")
        .select("id, created_at, correlation_id, user_id, step, status, message, detail")
        .in("step", CHECK_STEPS)
        .order("created_at", { ascending: false })
        .limit(60);
      query = correlationId ? query.eq("correlation_id", correlationId) : query.eq("vm_id", vmId!);
      const { data } = await query;
      if (!active || !data) return;
      setEvents(data as EventRow[]);

      const ids = [...new Set(data.map((e) => e.user_id).filter(Boolean))] as string[];
      if (ids.length) {
        const { data: profiles } = await supabase
          .from("profiles").select("id, display_name, email").in("id", ids);
        if (active && profiles) {
          setActors(Object.fromEntries(profiles.map((p) => [p.id, p.display_name || p.email || p.id])));
        }
      }
    })();

    return () => { active = false; };
  }, [vmId, correlationId]);

  if (!events.length) return null;

  // Latest terminal event per check.
  const latest = CHECK_STEPS
    .map((step) => events.find((e) => e.step === step && e.status !== "running"))
    .filter(Boolean) as EventRow[];

  const subnetEvents = events.filter((e) => e.step === "subnet-resolve" && e.status === "success");

  return (
    <div className={cn("space-y-4 rounded-xl border border-border bg-card p-5", className)}>
      <div className="flex items-center gap-2">
        <ShieldCheck className="h-4 w-4 text-primary" />
        <h3 className="text-sm font-medium text-foreground">Azure preflight checks</h3>
      </div>

      <div className="space-y-2">
        {latest.map((e) => {
          const detail = e.detail ?? {};
          const ok = e.status === "success";
          const extras = [
            str(detail.subscription_state) && `state ${str(detail.subscription_state)}`,
            str(detail.subscription_id) && `subscription ${str(detail.subscription_id)}`,
            str(detail.nsg_id) && `nsg ${str(detail.nsg_id)!.split("/").pop()}`,
            str(detail.route_table_id) && `route table ${str(detail.route_table_id)!.split("/").pop()}`,
          ].filter(Boolean) as string[];
          return (
            <div
              key={e.id}
              className={cn(
                "rounded-md border p-2.5",
                ok ? "border-border/60 bg-muted/30" : "border-destructive/40 bg-destructive/5",
              )}
            >
              <div className="flex items-start gap-2">
                {ok
                  ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                  : <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-xs font-medium text-foreground">{STEP_LABELS[e.step] ?? e.step}</span>
                    <span className="text-[10px] text-muted-foreground">{new Date(e.created_at).toLocaleString()}</span>
                  </div>
                  {e.message && (
                    <p className={cn("text-[11px]", ok ? "text-muted-foreground" : "text-destructive")}>{e.message}</p>
                  )}
                  {extras.length > 0 && (
                    <p className="mt-0.5 break-all font-mono text-[10px] text-muted-foreground">{extras.join(" · ")}</p>
                  )}
                  <p className="font-mono text-[10px] text-muted-foreground/70">ref: {e.correlation_id}</p>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {subnetEvents.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Network className="h-3.5 w-3.5 text-primary" />
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Subnet audit trail
            </p>
          </div>
          {subnetEvents.map((e) => {
            const d = e.detail ?? {};
            const source = str(d.source) ?? "resolved";
            const actor = str(d.triggered_by) ?? (e.user_id ? actors[e.user_id] ?? e.user_id : "system");
            return (
              <div key={e.id} className="space-y-1 rounded-md border border-border/60 bg-muted/30 p-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="text-[10px]">
                    {source === "created" ? "auto-created" : source === "discovered" ? "auto-discovered" : "configured"}
                  </Badge>
                  <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                    <UserRound className="h-3 w-3" /> {actor}
                  </span>
                  <span className="text-[10px] text-muted-foreground">
                    {new Date(str(d.resolved_at) ?? e.created_at).toLocaleString()}
                  </span>
                </div>
                {str(d.reuse_reason) && <p className="text-[11px] text-muted-foreground">{str(d.reuse_reason)}</p>}
                {str(d.subnet_id) && (
                  <p className="break-all font-mono text-[10px] text-foreground">subnet: {str(d.subnet_id)}</p>
                )}
                {str(d.vnet_id) && (
                  <p className="break-all font-mono text-[10px] text-muted-foreground">vnet: {str(d.vnet_id)}</p>
                )}
                <p className="text-[10px] text-muted-foreground">
                  {[
                    str(d.resource_group) && `resource group ${str(d.resource_group)}`,
                    str(d.region) && `region ${str(d.region)}`,
                    str(d.started_at) && `started ${new Date(str(d.started_at)!).toLocaleTimeString()}`,
                  ].filter(Boolean).join(" · ")}
                </p>
                <p className="font-mono text-[10px] text-muted-foreground/70">ref: {e.correlation_id}</p>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
