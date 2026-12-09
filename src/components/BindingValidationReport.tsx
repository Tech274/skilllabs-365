import { AlertTriangle, ShieldCheck, FileDown, CheckCircle2, Download, Loader2 } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { wizardFor, missingRequiredFields, bindingArtifacts, downloadArtifact, type WizardContext } from "@/lib/binding-wizard";


export interface BindingPreviewShape {
  provider: string;
  valid: boolean;
  errors: { field: string; message: string }[];
  warnings: { field: string; message: string }[];
  principal: string;
  scope: string;
  permissions: string[];
  ttl: string;
  revocation: string;
  risk: "low" | "medium" | "high";
}

const RISK_STYLE: Record<BindingPreviewShape["risk"], string> = {
  low: "text-success border-success/40 bg-success/10",
  medium: "text-warning border-warning/40 bg-warning/10",
  high: "text-destructive border-destructive/40 bg-destructive/10",
};

interface Props {
  preview: BindingPreviewShape;
  binding: Record<string, string>;
  templateId?: string;
  /** Live platform identity substituted into generated artifacts. */
  wizardContext?: WizardContext;
}

/**
 * Detailed validation report shown after "Validate & preview scope": resolved
 * permissions, the policy conditions that will apply, and every required field
 * still missing — all before anything is saved.
 */
export function BindingValidationReport({ preview, binding, templateId, wizardContext }: Props) {
  const def = wizardFor(preview.provider);
  const missing = missingRequiredFields(preview.provider, binding);
  const conditions = def ? def.conditions(binding) : [];
  const artifacts = bindingArtifacts(preview.provider, binding, wizardContext);
  const [busy, setBusy] = useState<string | null>(null);

  /**
   * Binding artifacts embed principals, scopes and account identifiers, so the
   * download is authorized server-side (admin-only) and audit-logged before the
   * file is produced — the admin route guard alone is not a security boundary.
   */
  const authorize = async (artifactId: string): Promise<boolean> => {
    const { data, error } = await supabase.functions.invoke("readiness-admin", {
      body: { action: "artifact_access", template_id: templateId ?? null, artifact: artifactId },
    });
    if (error || !data?.allowed) {
      toast.error("Not authorized to download binding artifacts", {
        description: "Only platform admins can export cloud binding details.",
      });
      return false;
    }
    return true;
  };

  const guarded = async (artifactId: string, run: () => void) => {
    setBusy(artifactId);
    try {
      if (await authorize(artifactId)) run();
    } finally {
      setBusy(null);
    }
  };

  const download = () => guarded("validation-report", () => {
    const report = {
      generated_at: new Date().toISOString(),
      template_id: templateId ?? null,
      provider: preview.provider,
      valid: preview.valid,
      risk: preview.risk,
      principal: preview.principal,
      scope: preview.scope,
      ttl: preview.ttl,
      revocation: preview.revocation,
      resolved_permissions: preview.permissions,
      policy_conditions: conditions,
      missing_required_fields: missing.map((f) => ({ field: f.key, label: f.label })),
      errors: preview.errors,
      warnings: preview.warnings,
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `binding-validation-${preview.provider}-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });


  return (
    <div className="rounded-lg border border-border bg-background/40 p-4 space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <ShieldCheck className="h-3.5 w-3.5" /> Validation report
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className={preview.valid ? "text-success border-success/40 bg-success/10" : "text-destructive border-destructive/40 bg-destructive/10"}>
            {preview.valid ? "Valid binding" : "Invalid binding"}
          </Badge>
          <Badge variant="outline" className={RISK_STYLE[preview.risk]}>{preview.risk} risk</Badge>
          <Button variant="ghost" size="sm" onClick={download} disabled={busy === "validation-report"}>
            {busy === "validation-report"
              ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
              : <FileDown className="h-3.5 w-3.5 mr-1.5" />} Export
          </Button>
        </div>
      </div>

      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        <div><dt className="text-muted-foreground">Principal</dt><dd className="font-mono break-all">{preview.principal}</dd></div>
        <div><dt className="text-muted-foreground">Scope</dt><dd className="font-mono break-all">{preview.scope}</dd></div>
        <div><dt className="text-muted-foreground">Time box</dt><dd>{preview.ttl}</dd></div>
        <div><dt className="text-muted-foreground">Revocation</dt><dd>{preview.revocation}</dd></div>
      </dl>

      <Section title="Resolved permissions">
        {preview.permissions.length === 0 ? (
          <li className="text-muted-foreground">No permissions resolved yet.</li>
        ) : (
          preview.permissions.map((p) => <li key={p} className="text-muted-foreground">{p}</li>)
        )}
      </Section>

      {conditions.length > 0 && (
        <Section title={`${def?.policyLabel ?? "Policy"} conditions`}>
          {conditions.map((c) => <li key={c} className="text-muted-foreground">{c}</li>)}
        </Section>
      )}

      {artifacts.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Binding artifacts</p>
          {artifacts.map((a) => (
            <div key={a.id} className="flex items-start justify-between gap-3 rounded-md border border-border/60 bg-card/40 p-2.5">
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">{a.label}</p>
                <p className="text-[11px] text-muted-foreground mt-0.5">{a.description}</p>
              </div>
              <Button variant="outline" size="sm" className="shrink-0" onClick={() => guarded(a.id, () => downloadArtifact(a))} disabled={busy === a.id}>
                {busy === a.id
                  ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  : <Download className="h-3.5 w-3.5 mr-1.5" />} JSON
              </Button>
            </div>
          ))}
        </div>
      )}



      <div className="space-y-1.5">
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Required fields</p>
        {missing.length === 0 ? (
          <p className="text-xs text-success flex items-center gap-1.5">
            <CheckCircle2 className="h-3.5 w-3.5" /> All required fields are set.
          </p>
        ) : (
          missing.map((f) => (
            <p key={f.key} className="text-xs text-destructive flex items-start gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
              <span><strong>{f.label}</strong> is missing — set it before saving.</span>
            </p>
          ))
        )}
      </div>

      {preview.errors.map((e) => (
        <p key={e.field + e.message} className="text-xs text-destructive flex items-start gap-1.5">
          <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" /><span><strong>{e.field}:</strong> {e.message}</span>
        </p>
      ))}
      {preview.warnings.map((w) => (
        <p key={w.field + w.message} className="text-xs text-warning flex items-start gap-1.5">
          <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" /><span><strong>{w.field}:</strong> {w.message}</span>
        </p>
      ))}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{title}</p>
      <ul className="list-disc pl-5 space-y-1 text-xs">{children}</ul>
    </div>
  );
}
