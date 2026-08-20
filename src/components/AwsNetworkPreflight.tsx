// Pre-provisioning AWS network preflight.
//
// Validates that the VPC / subnet / security group the launch would use can
// actually reach the lab's protocol ports from the Guacamole gateway, and shows
// the least-privilege security group rule diff before anything is provisioned.
import { useCallback, useState } from "react";
import {
  AlertTriangle, CheckCircle2, Loader2, Minus, Plus, ShieldCheck, Wand2, XCircle,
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
    heal ? setHealing(true) : setLoading(true);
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
    heal ? setHealing(false) : setLoading(false);
  }, [labTemplateId]);

  const report = data?.report;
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
