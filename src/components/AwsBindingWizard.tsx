import { useState } from "react";
import { Loader2, ShieldCheck, AlertTriangle, CheckCircle2, Copy } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";
import { edgeErrorMessage } from "@/lib/edge-error";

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
  open: boolean;
  onOpenChange: (v: boolean) => void;
  templateId: string;
  initial: Record<string, string>;
  /** Called after the binding is saved so the parent can refresh. */
  onSaved: (binding: Record<string, string>) => void;
}

const STEPS = ["Lab IAM role", "Trust policy", "Validate & save"] as const;

function trustPolicy(externalId: string) {
  return JSON.stringify(
    {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { AWS: "arn:aws:iam::<PLATFORM_ACCOUNT_ID>:root" },
          Action: "sts:AssumeRole",
          ...(externalId ? { Condition: { StringEquals: { "sts:ExternalId": externalId } } } : {}),
        },
      ],
    },
    null,
    2,
  );
}

/**
 * Guided setup for the AWS access binding. Walks an administrator through the
 * role ARN + external ID, shows the trust policy the role needs, and finishes
 * with a one-click "Validate & preview scope" before saving.
 */
export function AwsBindingWizard({ open, onOpenChange, templateId, initial, onSaved }: Props) {
  const [step, setStep] = useState(0);
  const [roleArn, setRoleArn] = useState(initial.role_arn ?? "");
  const [externalId, setExternalId] = useState(initial.external_id ?? "");
  const [sessionPolicy, setSessionPolicy] = useState(initial.session_policy ?? "");
  const [preview, setPreview] = useState<BindingPreviewShape | null>(null);
  const [busy, setBusy] = useState<"validate" | "save" | null>(null);

  const binding = {
    role_arn: roleArn.trim(),
    external_id: externalId.trim(),
    session_policy: sessionPolicy.trim(),
  };

  const validate = async () => {
    setBusy("validate");
    try {
      const { data, error } = await supabase.functions.invoke("cloud-access-session", {
        body: { action: "preview_binding", provider: "aws", binding, template_id: templateId },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      setPreview(data.preview as BindingPreviewShape);
      setStep(2);
    } catch (e) {
      toast({ title: "Could not validate binding", description: await edgeErrorMessage(e), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    setBusy("save");
    const provider_config = Object.fromEntries(Object.entries(binding).filter(([, v]) => v));
    const { error } = await supabase.from("access_templates").update({ provider_config }).eq("id", templateId);
    setBusy(null);
    if (error) return toast({ title: "Failed to save binding", description: error.message, variant: "destructive" });
    toast({ title: "AWS access binding saved", description: "Learners can now generate session credentials." });
    onSaved(binding);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>AWS access binding setup</DialogTitle>
        </DialogHeader>

        <ol className="flex items-center gap-2 text-[11px]">
          {STEPS.map((s, i) => (
            <li key={s} className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 ${i === step ? "border-primary/50 bg-primary/10 text-primary" : i < step ? "border-success/40 bg-success/10 text-success" : "border-border text-muted-foreground"}`}>
              <span className="font-mono">{i + 1}</span> {s}
            </li>
          ))}
        </ol>

        {step === 0 && (
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground">
              The platform assumes a role in your AWS account via STS and hands the learner temporary credentials plus a
              federated console link. Point it at a purpose-built lab role — never an administrator role.
            </p>
            <div className="space-y-1.5">
              <Label className="text-xs">Role ARN</Label>
              <Input value={roleArn} onChange={(e) => setRoleArn(e.target.value)} placeholder="arn:aws:iam::123456789012:role/SkilltrackLabRole" />
              <p className="text-[11px] text-muted-foreground">Must exist in the AWS account linked to this template's resource provider.</p>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">External ID (recommended)</Label>
              <Input value={externalId} onChange={(e) => setExternalId(e.target.value)} placeholder="skilltrack-lab-2026" />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Inline session policy JSON (optional)</Label>
              <Textarea rows={4} value={sessionPolicy} onChange={(e) => setSessionPolicy(e.target.value)} placeholder='{"Version":"2012-10-17","Statement":[...]}' className="font-mono text-xs" />
            </div>
          </div>
        )}

        {step === 1 && (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Attach this trust policy to <code className="font-mono">{roleArn || "your lab role"}</code> in AWS IAM so the
              platform is allowed to assume it. Replace the placeholder with the AWS account ID of the resource provider
              credentials configured under Admin → Resource Providers.
            </p>
            <pre className="rounded-lg border border-border bg-background/60 p-3 text-[11px] font-mono overflow-x-auto">{trustPolicy(externalId)}</pre>
            <Button
              variant="outline"
              size="sm"
              onClick={() => { navigator.clipboard.writeText(trustPolicy(externalId)); toast({ title: "Trust policy copied" }); }}
            >
              <Copy className="h-3.5 w-3.5 mr-1.5" /> Copy trust policy
            </Button>
            <div className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-[11px] text-warning">
              A missing or mismatched trust policy is what causes “STS AssumeRole failed (403): … is not authorized to
              perform: sts:AssumeRole”. Fix it here before learners try again.
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-3">
            {!preview ? (
              <p className="text-xs text-muted-foreground">Run the validation to preview the scope that will be issued.</p>
            ) : (
              <div className="rounded-lg border border-border bg-background/40 p-4 space-y-3">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    <ShieldCheck className="h-3.5 w-3.5" /> Least-privilege preview
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" className={preview.valid ? "text-success border-success/40 bg-success/10" : "text-destructive border-destructive/40 bg-destructive/10"}>
                      {preview.valid ? "Valid binding" : "Invalid binding"}
                    </Badge>
                    <Badge variant="outline" className={RISK_STYLE[preview.risk]}>{preview.risk} risk</Badge>
                  </div>
                </div>
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div><dt className="text-muted-foreground">Principal</dt><dd className="font-mono break-all">{preview.principal}</dd></div>
                  <div><dt className="text-muted-foreground">Scope</dt><dd className="font-mono break-all">{preview.scope}</dd></div>
                  <div><dt className="text-muted-foreground">Time box</dt><dd>{preview.ttl}</dd></div>
                  <div><dt className="text-muted-foreground">Revocation</dt><dd>{preview.revocation}</dd></div>
                </dl>
                {preview.permissions.length > 0 && (
                  <ul className="list-disc pl-5 space-y-1 text-xs text-muted-foreground">
                    {preview.permissions.map((p) => <li key={p}>{p}</li>)}
                  </ul>
                )}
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
            )}
          </div>
        )}

        <DialogFooter className="flex-wrap gap-2">
          {step > 0 && <Button variant="ghost" onClick={() => setStep((s) => s - 1)}>Back</Button>}
          {step < 2 && <Button variant="outline" onClick={() => setStep((s) => s + 1)}>Next</Button>}
          <Button onClick={validate} disabled={busy !== null || !roleArn.trim()} variant={step === 2 ? "outline" : "default"}>
            {busy === "validate" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <ShieldCheck className="h-4 w-4 mr-2" />}
            Validate &amp; preview scope
          </Button>
          <Button onClick={save} disabled={busy !== null || !preview?.valid}>
            {busy === "save" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <CheckCircle2 className="h-4 w-4 mr-2" />}
            Save binding
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
