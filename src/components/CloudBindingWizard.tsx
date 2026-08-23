import { useEffect, useMemo, useState } from "react";
import { Loader2, ShieldCheck, CheckCircle2, Copy, KeyRound, XCircle, PlayCircle, Lock } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";
import { edgeErrorMessage } from "@/lib/edge-error";
import { wizardFor, type WizardContext } from "@/lib/binding-wizard";
import { BindingValidationReport, type BindingPreviewShape } from "@/components/BindingValidationReport";
import { useAuth } from "@/hooks/use-auth";

export type { BindingPreviewShape };

interface Props {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  provider: string;
  templateId: string;
  initial: Record<string, string>;
  /** Called after the binding is saved so the parent can refresh. */
  onSaved: (binding: Record<string, string>) => void;
}

interface ImpersonationResult {
  ok: boolean;
  platform_service_account: string;
  lab_service_account: string;
  granted_permissions: string[];
  missing_permissions: string[];
  service_account?: {
    display_name?: string | null;
    unique_id?: string | null;
    disabled?: boolean | null;
    project_id?: string | null;
  };
  message: string;
  remediation?: string;
  token_minted?: boolean;
  token_expires_at?: string | null;
  token_expires_in_seconds?: number | null;
  token_revocation?: "revoked" | "revoke_failed" | "not_attempted";
  test_id?: string;
  retry?: { attempts: number; rate_limited: boolean; retry_after_seconds: number | null };
  duration_ms?: number;
}

/**
 * Guided setup for a cloud access binding (AWS / Azure / GCP). Collects the
 * required identifiers, shows the exact JSON policy the administrator must
 * apply in the cloud (with the real platform service account substituted in),
 * verifies GCP impersonation before it is enabled, then validates the
 * least-privilege scope and produces a detailed report before saving.
 */
export function CloudBindingWizard({ open, onOpenChange, provider, templateId, initial, onSaved }: Props) {
  const def = wizardFor(provider);
  const isGcp = provider === "gcp";
  // Only platform admins may read or change IAM impersonation settings, so the
  // verify / live-test controls stay disabled for everyone else.
  const { isAdmin, roleLoading } = useAuth();
  const canManageImpersonation = isAdmin && !roleLoading;
  const steps = useMemo(
    () => (isGcp ? ["Identifiers", "Policy", "Verify impersonation", "Validate & save"] : ["Identifiers", "Policy", "Validate & save"]),
    [isGcp],
  );
  const lastStep = steps.length - 1;
  const verifyStep = isGcp ? 2 : -1;

  const [step, setStep] = useState(0);
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries((wizardFor(provider)?.fields ?? []).map((f) => [f.key, initial[f.key] ?? ""])),
  );
  const [preview, setPreview] = useState<BindingPreviewShape | null>(null);
  const [busy, setBusy] = useState<"validate" | "save" | "verify" | "test" | null>(null);
  const [identity, setIdentity] = useState<{ client_email: string; project_id: string | null } | null>(null);
  const [identityError, setIdentityError] = useState<string | null>(null);
  const [verifyResult, setVerifyResult] = useState<ImpersonationResult | null>(null);
  const [testResult, setTestResult] = useState<ImpersonationResult | null>(null);

  // Resolve the governing service account so the policy shows a real member.
  useEffect(() => {
    if (!open || !isGcp) return;
    let cancelled = false;
    (async () => {
      try {
        const { data, error } = await supabase.functions.invoke("cloud-access-session", {
          body: { action: "gcp_identity", template_id: templateId },
        });
        if (error) throw error;
        if (data?.error) throw new Error(data.error);
        if (!cancelled) {
          setIdentity(data.identity);
          setIdentityError(null);
        }
      } catch (e) {
        if (!cancelled) setIdentityError(await edgeErrorMessage(e));
      }
    })();
    return () => { cancelled = true; };
  }, [open, isGcp, templateId]);

  // Editing the target invalidates any previous proof of impersonation.
  useEffect(() => {
    setVerifyResult(null);
    setTestResult(null);
  }, [values.lab_service_account]);

  if (!def) return null;

  const binding = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, (v ?? "").trim()]));
  const wizardContext: WizardContext = { platformServiceAccount: identity?.client_email ?? null };
  const policyDoc = def.policy(binding, wizardContext);
  const requiredMissing = def.fields.some((f) => f.required && !binding[f.key]);
  const labSa = isGcp ? (binding.lab_service_account ?? "") : "";
  const impersonationVerified = Boolean(verifyResult?.ok || testResult?.ok);
  // Impersonation must be proven before the binding that relies on it is saved.
  const impersonationBlocked = isGcp && !!labSa && !impersonationVerified;

  const runImpersonation = async (mode: "verify" | "test") => {
    setBusy(mode);
    try {
      const { data, error } = await supabase.functions.invoke("cloud-access-session", {
        body: {
          action: mode === "test" ? "gcp_impersonation_test" : "gcp_verify_impersonation",
          template_id: templateId,
          lab_service_account: labSa,
          project_id: binding.project_id || null,
        },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      const result = data.result as ImpersonationResult;
      if (mode === "test") setTestResult(result); else setVerifyResult(result);
      toast({
        title: mode === "test" ? (result.ok ? "Impersonation test passed" : "Impersonation test failed") : (result.ok ? "Binding verified" : "Binding not ready"),
        description: result.message,
        variant: result.ok ? undefined : "destructive",
      });
    } catch (e) {
      toast({ title: "Impersonation check failed", description: await edgeErrorMessage(e), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  const validate = async () => {
    setBusy("validate");
    try {
      const { data, error } = await supabase.functions.invoke("cloud-access-session", {
        body: { action: "preview_binding", provider, binding, template_id: templateId },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      setPreview(data.preview as BindingPreviewShape);
      setStep(lastStep);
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
    if (error) {
      setBusy(null);
      return toast({ title: "Failed to save binding", description: error.message, variant: "destructive" });
    }
    if (isGcp) {
      // Audit who changed the impersonation configuration and what proof they had.
      await supabase.functions.invoke("cloud-access-session", {
        body: {
          action: "gcp_record_binding_change",
          template_id: templateId,
          before: initial,
          after: {
            ...provider_config,
            platform_service_account: identity?.client_email ?? null,
            impersonation_verified: impersonationVerified,
            impersonation_token_minted: testResult?.token_minted ?? false,
          },
        },
      }).catch(() => undefined);
    }
    setBusy(null);
    toast({ title: "Access binding saved", description: "Learners can now generate session credentials." });
    onSaved(binding);
    onOpenChange(false);
  };

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast({ title: `${label} copied`, description: "Paste it straight into your cloud console." });
    } catch {
      toast({ title: "Copy failed", description: "Select the text and copy it manually.", variant: "destructive" });
    }
  };

  const renderResult = (result: ImpersonationResult, title: string) => (
    <div className={`rounded-lg border p-3 space-y-2 text-[11px] ${result.ok ? "border-success/40 bg-success/5" : "border-destructive/40 bg-destructive/5"}`}>
      <div className="flex items-center gap-2">
        {result.ok ? <CheckCircle2 className="h-4 w-4 text-success" /> : <XCircle className="h-4 w-4 text-destructive" />}
        <span className="font-medium">{title}</span>
        {result.token_minted && <Badge variant="outline">token minted</Badge>}
        {typeof result.duration_ms === "number" && <span className="text-muted-foreground">{result.duration_ms} ms</span>}
      </div>
      <p className="text-muted-foreground">{result.message}</p>
      <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 font-mono">
        <dt className="text-muted-foreground">Lab SA</dt><dd className="break-all">{result.lab_service_account}</dd>
        {result.service_account?.display_name && (<><dt className="text-muted-foreground">Name</dt><dd>{result.service_account.display_name}</dd></>)}
        {result.service_account?.unique_id && (<><dt className="text-muted-foreground">Unique ID</dt><dd>{result.service_account.unique_id}</dd></>)}
        {result.service_account?.project_id && (<><dt className="text-muted-foreground">Project</dt><dd>{result.service_account.project_id}</dd></>)}
        {result.service_account?.disabled != null && (<><dt className="text-muted-foreground">Disabled</dt><dd>{String(result.service_account.disabled)}</dd></>)}
        {result.token_expires_at && (
          <><dt className="text-muted-foreground">Token expiry</dt>
            <dd>
              {new Date(result.token_expires_at).toLocaleString()}
              {typeof result.token_expires_in_seconds === "number" && ` (${result.token_expires_in_seconds}s)`}
            </dd></>
        )}
        {result.token_revocation && (<><dt className="text-muted-foreground">Revocation</dt><dd>{result.token_revocation.replace("_", " ")}</dd></>)}
        {result.test_id && (<><dt className="text-muted-foreground">Test ID</dt><dd className="break-all">{result.test_id}</dd></>)}
        {result.retry?.rate_limited && (
          <><dt className="text-muted-foreground">Rate limit</dt>
            <dd>Google returned 429 — {result.retry.attempts} attempt(s){result.retry.retry_after_seconds ? `, retry after ${result.retry.retry_after_seconds}s` : ""}</dd></>
        )}
        <dt className="text-muted-foreground">Granted</dt>
        <dd className="break-all">{result.granted_permissions.length ? result.granted_permissions.join(", ") : "none"}</dd>
        {result.missing_permissions.length > 0 && (<><dt className="text-muted-foreground">Missing</dt><dd className="break-all">{result.missing_permissions.join(", ")}</dd></>)}
      </dl>
      {result.remediation && (
        <div className="space-y-1.5">
          <pre className="rounded border border-border bg-background/60 p-2 font-mono overflow-x-auto">{result.remediation}</pre>
          <Button variant="outline" size="sm" onClick={() => copy(result.remediation!, "Grant command")}>
            <Copy className="h-3.5 w-3.5 mr-1.5" /> Copy grant command
          </Button>
        </div>
      )}
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{def.title}</DialogTitle>
        </DialogHeader>

        <ol className="flex items-center gap-2 text-[11px]">
          {steps.map((s, i) => (
            <li key={s} className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 ${i === step ? "border-primary/50 bg-primary/10 text-primary" : i < step ? "border-success/40 bg-success/10 text-success" : "border-border text-muted-foreground"}`}>
              <span className="font-mono">{i + 1}</span> {s}
            </li>
          ))}
        </ol>

        {step === 0 && (
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground">{def.intro}</p>
            {def.fields.map((f) => (
              <div key={f.key} className="space-y-1.5">
                <Label className="text-xs">{f.label}</Label>
                {f.multiline ? (
                  <Textarea
                    rows={4}
                    className="font-mono text-xs"
                    value={values[f.key] ?? ""}
                    placeholder={f.placeholder}
                    onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  />
                ) : (
                  <Input
                    value={values[f.key] ?? ""}
                    placeholder={f.placeholder}
                    onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  />
                )}
                {f.hint && <p className="text-[11px] text-muted-foreground">{f.hint}</p>}
              </div>
            ))}
          </div>
        )}

        {step === 1 && (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">{def.policyHelp}</p>
            {isGcp && (
              <div className="rounded-lg border border-border bg-muted/30 p-3 text-[11px] space-y-1.5">
                <div className="flex items-center gap-2 font-medium">
                  <KeyRound className="h-3.5 w-3.5 text-primary" /> Platform service account (the impersonator)
                </div>
                {identity ? (
                  <div className="flex items-center gap-2">
                    <code className="font-mono break-all">{identity.client_email}</code>
                    <Button variant="ghost" size="sm" onClick={() => copy(identity.client_email, "Service account")}>
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ) : (
                  <p className="text-muted-foreground">
                    {identityError ?? "Resolving the governing service account from the GCP resource provider…"}
                  </p>
                )}
              </div>
            )}
            <pre className="rounded-lg border border-border bg-background/60 p-3 text-[11px] font-mono overflow-x-auto">{policyDoc}</pre>
            <Button variant="outline" size="sm" onClick={() => copy(policyDoc, def.policyLabel)}>
              <Copy className="h-3.5 w-3.5 mr-1.5" /> Copy {def.policyLabel.toLowerCase()}
            </Button>
            <div className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-[11px] text-warning">
              {def.policyWarning}
            </div>
          </div>
        )}

        {step === verifyStep && (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Impersonation stays disabled until the platform service account is proven to hold
              <code className="mx-1 font-mono">roles/iam.serviceAccountTokenCreator</code>
              on the lab service account. Verify the binding, then run a live test that mints and discards a short-lived token.
            </p>
            {!canManageImpersonation && (
              <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-[11px] text-warning">
                <Lock className="h-3.5 w-3.5 inline mr-1.5" />
                You do not have permission to view or modify IAM impersonation settings. Ask a platform administrator to
                verify the token-creator binding.
              </div>
            )}
            {!labSa ? (
              <div className="rounded-lg border border-border bg-muted/30 p-3 text-[11px] text-muted-foreground">
                No lab service account is set, so impersonation is not used by this template. It will issue a learner IAM role grant only.
              </div>
            ) : (
              <>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" onClick={() => runImpersonation("verify")} disabled={busy !== null || !canManageImpersonation}>
                    {busy === "verify" ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5 mr-1.5" />}
                    Verify token-creator binding
                  </Button>
                  <Button size="sm" onClick={() => runImpersonation("test")} disabled={busy !== null || !canManageImpersonation}>
                    {busy === "test" ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <PlayCircle className="h-3.5 w-3.5 mr-1.5" />}
                    Run live impersonation test
                  </Button>
                </div>
                {verifyResult && renderResult(verifyResult, "Binding verification")}
                {testResult && renderResult(testResult, "Live impersonation test")}
                {!verifyResult && !testResult && (
                  <p className="text-[11px] text-muted-foreground">
                    Every check is recorded in the admin audit log with the actor, target service account and outcome.
                  </p>
                )}
              </>
            )}
          </div>
        )}

        {step === lastStep && (
          <div className="space-y-3">
            {impersonationBlocked && (
              <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-[11px] text-destructive">
                Impersonation is not verified yet. Go back to “Verify impersonation” and confirm the token-creator binding before saving.
              </div>
            )}
            {!preview ? (
              <p className="text-xs text-muted-foreground">Run the validation to preview the scope that will be issued.</p>
            ) : (
              <BindingValidationReport preview={preview} binding={binding} templateId={templateId} wizardContext={wizardContext} />
            )}
          </div>
        )}

        <DialogFooter className="flex-wrap gap-2">
          {step > 0 && <Button variant="ghost" onClick={() => setStep((s) => s - 1)}>Back</Button>}
          {step < lastStep && <Button variant="outline" onClick={() => setStep((s) => s + 1)}>Next</Button>}
          <Button onClick={validate} disabled={busy !== null || requiredMissing} variant={step === lastStep ? "outline" : "default"}>
            {busy === "validate" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <ShieldCheck className="h-4 w-4 mr-2" />}
            Validate &amp; preview scope
          </Button>
          <Button onClick={save} disabled={busy !== null || !preview?.valid || impersonationBlocked}>
            {busy === "save" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <CheckCircle2 className="h-4 w-4 mr-2" />}
            Save binding
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
