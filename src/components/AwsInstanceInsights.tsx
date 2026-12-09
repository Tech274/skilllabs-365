// AWS-side insight panel for a lab instance: CloudWatch metrics, EC2 status
// checks / system log tail, resource tags and a live per-session cost snapshot.
// Rendered only for AWS-backed VMs; Azure labs get their detail elsewhere.
import { useCallback, useEffect, useState } from "react";
import { Activity, AlertTriangle, DollarSign, Loader2, RefreshCw, Tag } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/integrations/supabase/client";
import { cn } from "@/lib/utils";

interface AwsInsights {
  supported: boolean;
  region?: string;
  instance_id?: string;
  instance?: {
    state: string;
    instance_type: string;
    public_ip: string | null;
    private_ip: string | null;
    availability_zone: string | null;
    launch_time: string | null;
  } | null;
  tags?: Record<string, string>;
  credentials?: { source: string; expires_at: string | null };
  events?: { step: string; status: string; message: string; at: string | null }[];
  metrics?: Record<string, number | null>;
  logs?: { at: string; message: string }[];
  console_output?: string | null;
  cost?: {
    currency: string;
    hourly_rate: number;
    billable_hours: number;
    estimated_cost: number;
    accruing: boolean;
    since: string;
    allowed_minutes?: number;
    anomaly?: {
      anomalous: boolean;
      severity: "ok" | "warning" | "critical";
      expected_cost: number;
      projected_cost: number;
      ratio: number;
      reasons: string[];
      recommendation: string | null;
    } | null;
  } | null;
}

const REFRESH_MS = 60_000;

export function AwsInstanceInsights({ vmId, className }: { vmId: string; className?: string }) {
  const [data, setData] = useState<AwsInsights | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const { data: res, error: err } = await supabase.functions.invoke("aws-observability", {
      body: { vm_id: vmId },
    });
    if (err) setError(err.message);
    else if (res?.error) setError(String(res.error));
    else {
      setError(null);
      setData(res as AwsInsights);
    }
    setLoading(false);
  }, [vmId]);

  useEffect(() => {
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  if (loading && !data) return null;
  if (error || !data?.supported) {
    if (!error) return null;
    return (
      <Card className={className}>
        <CardContent className="p-4 text-xs text-destructive">AWS insights unavailable: {error}</CardContent>
      </Card>
    );
  }

  const cost = data?.cost;

  return (
    <Card className={className}>
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Activity className="h-4 w-4 text-primary" />
          AWS instance insights
          {data?.instance?.state && <Badge variant="outline" className="text-[10px]">{data.instance.state}</Badge>}
        </CardTitle>
        <Button size="sm" variant="ghost" className="h-7 gap-1 text-[11px]" onClick={load} disabled={loading}>
          {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
          Refresh
        </Button>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        {data?.instance && (
          <div className="grid grid-cols-2 gap-2 font-mono text-[11px] text-muted-foreground">
            <span>{data.instance_id}</span>
            <span>{data.instance.instance_type} · {data.region}</span>
            <span>public {data.instance.public_ip ?? "—"}</span>
            <span>private {data.instance.private_ip ?? "—"}</span>
            {data.credentials && (
              <span className="col-span-2">
                credentials: {data.credentials.source}
                {data.credentials.expires_at ? ` · refresh at ${new Date(data.credentials.expires_at).toLocaleTimeString()}` : ""}
              </span>
            )}
          </div>
        )}

        {cost && (
          <div className="rounded-md border border-border/60 bg-muted/30 p-3">
            <p className="flex items-center gap-1 font-medium">
              <DollarSign className="h-3.5 w-3.5 text-primary" />
              {cost.currency} {cost.estimated_cost.toFixed(2)}
              <span className="font-normal text-muted-foreground">
                · {cost.billable_hours.toFixed(2)}h @ {cost.hourly_rate.toFixed(4)}/hr
              </span>
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {cost.accruing ? "Accruing now" : "Final"} · since {new Date(cost.since).toLocaleString()}
              {cost.anomaly ? ` · expected ${cost.currency} ${cost.anomaly.expected_cost.toFixed(2)}` : ""}
            </p>
            {cost.anomaly?.anomalous && (
              <div
                className={cn(
                  "mt-2 rounded-md border p-2 text-[11px]",
                  cost.anomaly.severity === "critical"
                    ? "border-destructive/50 bg-destructive/10 text-destructive"
                    : "border-warning/50 bg-warning/10 text-warning",
                )}
              >
                <p className="flex items-center gap-1 font-medium">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  Cost anomaly ({cost.anomaly.severity}) · {cost.anomaly.ratio}x expected
                </p>
                {cost.anomaly.reasons.map((r, i) => <p key={i} className="mt-0.5">{r}</p>)}
                {cost.anomaly.recommendation && (
                  <p className="mt-0.5 font-medium">→ {cost.anomaly.recommendation}</p>
                )}
              </div>
            )}
          </div>
        )}

        {data?.metrics && Object.keys(data.metrics).length > 0 && (
          <div className="grid grid-cols-3 gap-2">
            {Object.entries(data.metrics).map(([k, v]) => (
              <div key={k} className="rounded-md border border-border/60 p-2">
                <p className="text-[10px] uppercase text-muted-foreground">{k}</p>
                <p className="font-mono">{v === null ? "—" : Number(v).toFixed(2)}</p>
              </div>
            ))}
          </div>
        )}

        {data?.tags && Object.keys(data.tags).length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            <Tag className="h-3 w-3 text-muted-foreground" />
            {Object.entries(data.tags).map(([k, v]) => (
              <Badge key={k} variant="secondary" className="text-[10px] font-normal">{k}: {v}</Badge>
            ))}
          </div>
        )}

        {data?.events && data.events.length > 0 && (
          <ul className="space-y-1">
            {data.events.map((e, i) => (
              <li key={`${e.step}-${i}`} className="flex items-start gap-2">
                <span
                  className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${
                    e.status === "failed" ? "bg-destructive" : e.status === "success" ? "bg-primary" : "bg-muted-foreground"
                  }`}
                />
                <span className="text-muted-foreground">
                  <span className="text-foreground">{e.step}</span> — {e.message}
                  {e.at ? ` · ${new Date(e.at).toLocaleTimeString()}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}

        {data?.logs && data.logs.length > 0 && (
          <pre className="max-h-40 overflow-auto rounded-md bg-muted/40 p-2 text-[10px] leading-relaxed">
            {data.logs.map((l) => `${new Date(l.at).toLocaleTimeString()}  ${l.message}`).join("\n")}
          </pre>
        )}
      </CardContent>
    </Card>
  );
}
