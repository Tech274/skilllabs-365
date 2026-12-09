// Pre-provisioning AWS network preflight.
//
// Validates that the VPC / subnet / security group the launch would use can
// actually reach the lab's protocol ports from the Guacamole gateway, and shows
// the least-privilege security group rule diff before anything is provisioned.
import { useCallback, useState } from "react";
import {
  AlertTriangle, CheckCircle2, Globe2, Loader2, Minus, Plus, Radio, ShieldCheck, Wand2, XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { supabase } from "@/integrations/supabase/client";
import { readFunctionError } from "@/lib/function-error";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

export interface RuleChange {
  action: "add" | "remove" | "keep";
  protocol: string;
  port: number;
  cidr: string;
  label: string;
  reason: string;
}

interface ReachabilityCheck {
  id: string;
  label: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  remediation?: string;
  auto_fix?: string;
}

interface TcpProbe {
  id: string;
  label: string;
  host: string;
  port: number;
  reachable: boolean;
  latency_ms: number | null;
  error: string | null;
  meaning: string;
}

interface ProbeReport {
  ran_at: string;
  gateway_host: string | null;
  target_host: string | null;
  probes: TcpProbe[];
  gateway_up: boolean;
  lab_ports_open: boolean | null;
  summary: string;
}

interface RegionReadiness {
  region: string;
  label: string;
  role: "primary" | "failover";
  status: "ready" | "degraded" | "unavailable";
  instance_type_offered: boolean | null;
  hourly_rate: number | null;
  findings: string[];
  guidance: string[];
}

interface FailoverReport {
  primary_region: string;
  regions: RegionReadiness[];
  recommended_failover: string | null;
  failover_ready: boolean;
  summary: string;
}

interface PreflightResult {
  supported: boolean;
  region?: string;
  provider_name?: string;
  network?: { vpcId: string; subnetId: string; securityGroupId: string };
  report?: {
    checks: ReachabilityCheck[];
    reachable: boolean;
    auto_fixes: string[];
    source_cidrs: string[];
    rule_plan: { changes: RuleChange[]; compliant: boolean; warnings: string[] };
  };
  probes?: ProbeReport | null;
  failover?: FailoverReport | null;
  healed?: { applied: string[]; errors: string[] } | null;
  pricing?: { instance_type: string; hourly_rate: number; currency: string; price_model: string };
}

const STATUS_ICON = {
  ok: <CheckCircle2 className="h-3.5 w-3.5 text-success" />,
  warn: <AlertTriangle className="h-3.5 w-3.5 text-warning" />,
  fail: <XCircle className="h-3.5 w-3.5 text-destructive" />,
};

export function AwsNetworkPreflight({
  labTemplateId,
  className,
}: {
  labTemplateId: string;
  className?: string;
}) {
  const [data, setData] = useState<PreflightResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [healing, setHealing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async (heal: boolean) => {
    if (heal) setHealing(true); else setLoading(true);
    setError(null);
    const { data: res, error: err } = await supabase.functions.invoke("aws-lab-preflight", {
      body: { lab_template_id: labTemplateId, heal },
    });
    if (err || res?.error) {
      setError(await readFunctionError(err, res));
    } else {
      setData(res as PreflightResult);
      if (heal) {
        const applied = (res as PreflightResult).healed?.applied ?? [];
        toast({
          title: applied.length ? "Network self-healed" : "Nothing to fix",
          description: applied.length ? applied.join(" ") : "The lab network already met every requirement.",
        });
      }
    }
    if (heal) setHealing(false); else setLoading(false);
  }, [labTemplateId]);

  const report = data?.report;
  const probes = data?.probes;
  const failover = data?.failover;
  const changes = report?.rule_plan.changes ?? [];
  const adds = changes.filter((c) => c.action === "add");
  const removes = changes.filter((c) => c.action === "remove");
  const keeps = changes.filter((c) => c.action === "keep");

  return (
    <div className={cn("space-y-2", className)}>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 text-xs"
          disabled={loading || healing}
          onClick={() => run(false)}
        >
          {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <ShieldCheck className="h-3 w-3" />}
          Check network &amp; rules
        </Button>
        {report && !report.reachable && report.auto_fixes.length > 0 && (
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 text-xs"
            disabled={healing}
            onClick={() => run(true)}
          >
            {healing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Wand2 className="h-3 w-3" />}
            Fix automatically
          </Button>
        )}
        {report && (
          <Badge variant={report.reachable ? "outline" : "destructive"} className="text-[10px]">
            {report.reachable ? "Gateway reachable" : "Gateway blocked"}
          </Badge>
        )}
        {probes && (
          <Badge variant={probes.gateway_up ? "outline" : "destructive"} className="gap-1 text-[10px]">
            <Radio className="h-3 w-3" />
            {probes.gateway_up ? "Live probe OK" : "Live probe failed"}
          </Badge>
        )}
        {failover && (
          <Badge variant={failover.failover_ready ? "outline" : "secondary"} className="gap-1 text-[10px]">
            <Globe2 className="h-3 w-3" />
            {failover.failover_ready
              ? `Failover: ${failover.recommended_failover}`
              : "No failover region"}
          </Badge>
        )}
      </div>

      {error && <p className="text-xs text-destructive">{error}</p>}

      {data && data.supported === false && (
        <p className="text-[11px] text-muted-foreground">Network preflight applies to AWS labs only.</p>
      )}

      {report && (
        <div className="space-y-2 rounded-md border border-border/60 bg-muted/20 p-3 text-[11px]">
          <p className="font-mono text-muted-foreground">
            {data?.provider_name} · {data?.region} · {data?.network?.vpcId} / {data?.network?.subnetId} / {data?.network?.securityGroupId}
          </p>

          <ul className="space-y-1">
            {report.checks.map((c) => (
              <li key={c.id} className="flex items-start gap-2">
                <span className="mt-0.5">{STATUS_ICON[c.status]}</span>
                <span>
                  <span className="font-medium text-foreground">{c.label}: </span>
                  <span className="text-muted-foreground">{c.detail}</span>
                  {c.remediation && <span className="block text-muted-foreground/80">→ {c.remediation}</span>}
                </span>
              </li>
            ))}
          </ul>

          {probes && (
            <div className="border-t border-border/60 pt-2">
              <p className="mb-1 font-medium text-foreground">Live TCP probes</p>
              <ul className="space-y-1">
                {probes.probes.map((p) => (
                  <li key={p.id} className="flex items-start gap-2">
                    <span className="mt-0.5">{p.reachable ? STATUS_ICON.ok : STATUS_ICON.fail}</span>
                    <span>
                      <span className="font-medium text-foreground">{p.label}</span>
                      {p.reachable
                        ? <span className="text-muted-foreground"> — answered in {p.latency_ms}ms</span>
                        : <span className="text-destructive"> — {p.error ?? "no response"}</span>}
                      {!p.reachable && <span className="block text-muted-foreground/80">→ {p.meaning}</span>}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-muted-foreground">{probes.summary}</p>
            </div>
          )}

          {failover && (
            <div className="border-t border-border/60 pt-2">
              <p className="mb-1 font-medium text-foreground">Cross-region failover</p>
              <ul className="space-y-1">
                {failover.regions.map((r) => (
                  <li key={r.region} className="flex items-start gap-2">
                    <span className="mt-0.5">
                      {r.status === "ready" ? STATUS_ICON.ok : r.status === "degraded" ? STATUS_ICON.warn : STATUS_ICON.fail}
                    </span>
                    <span>
                      <span className="font-medium text-foreground">{r.label} ({r.role})</span>
                      <span className="text-muted-foreground">
                        {" "}— {r.status}
                        {r.hourly_rate != null && ` · USD ${r.hourly_rate.toFixed(4)}/h`}
                      </span>
                      {r.findings.map((f, i) => (
                        <span key={i} className="block text-muted-foreground/80">{f}</span>
                      ))}
                      {r.guidance.map((g, i) => (
                        <span key={i} className="block text-muted-foreground/80">→ {g}</span>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-muted-foreground">{failover.summary}</p>
            </div>
          )}

          <div className="border-t border-border/60 pt-2">
            <p className="mb-1 font-medium text-foreground">
              Least-privilege security group diff
              {report.rule_plan.compliant && <span className="ml-1 font-normal text-muted-foreground">(no changes needed)</span>}
            </p>
            <ul className="space-y-0.5 font-mono">
              {adds.map((c, i) => (
                <li key={`a${i}`} className="flex items-center gap-1 text-success">
                  <Plus className="h-3 w-3" /> allow {c.protocol}/{c.port} from {c.cidr} — {c.label}
                </li>
              ))}
              {removes.map((c, i) => (
                <li key={`r${i}`} className="flex items-center gap-1 text-destructive">
                  <Minus className="h-3 w-3" /> revoke {c.protocol}/{c.port} from {c.cidr} — {c.reason}
                </li>
              ))}
              {keeps.map((c, i) => (
                <li key={`k${i}`} className="text-muted-foreground">= {c.protocol}/{c.port} from {c.cidr}</li>
              ))}
            </ul>
            {report.rule_plan.warnings.map((w, i) => (
              <p key={i} className="mt-1 text-warning">{w}</p>
            ))}
          </div>

          {data?.pricing && (
            <p className="border-t border-border/60 pt-2 text-muted-foreground">
              {data.pricing.instance_type} · {data.pricing.price_model} ·{" "}
              {data.pricing.currency} {data.pricing.hourly_rate.toFixed(4)}/hour
            </p>
          )}

          {data?.healed?.errors?.length ? (
            <p className="text-destructive">{data.healed.errors.join(" ")}</p>
          ) : null}
        </div>
      )}
    </div>
  );
}
