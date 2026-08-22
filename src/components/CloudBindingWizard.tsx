import { useState } from "react";
import { Loader2, ShieldCheck, CheckCircle2, Copy } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";
import { edgeErrorMessage } from "@/lib/edge-error";
import { wizardFor } from "@/lib/binding-wizard";
import { BindingValidationReport, type BindingPreviewShape } from "@/components/BindingValidationReport";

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

const STEPS = ["Identifiers", "Policy", "Validate & save"] as const;

/**
 * Guided setup for a cloud access binding (AWS / Azure / GCP). Collects the
 * required identifiers, shows the exact JSON policy the administrator must
 * apply in the cloud (one-click copy), then validates the least-privilege scope
 * and produces a detailed report before saving.
 */
export function CloudBindingWizard({ open, onOpenChange, provider, templateId, initial, onSaved }: Props) {
  const def = wizardFor(provider);
  const [step, setStep] = useState(0);
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries((wizardFor(provider)?.fields ?? []).map((f) => [f.key, initial[f.key] ?? ""])),
  );
  const [preview, setPreview] = useState<BindingPreviewShape | null>(null);
  const [busy, setBusy] = useState<"validate" | "save" | null>(null);

  if (!def) return null;

  const binding = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, (v ?? "").trim()]));
  const policyDoc = def.policy(binding);
  const requiredMissing = def.fields.some((f) => f.required && !binding[f.key]);

  const validate = async () => {
    setBusy("validate");
    try {
      const { data, error } = await supabase.functions.invoke("cloud-access-session", {
        body: { action: "preview_binding", provider, binding, template_id: templateId },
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
    toast({ title: "Access binding saved", description: "Learners can now generate session credentials." });
    onSaved(binding);
    onOpenChange(false);
  };

  const copyPolicy = async () => {
    try {
      await navigator.clipboard.writeText(policyDoc);
      toast({ title: `${def.policyLabel} copied`, description: "Paste it straight into your cloud console." });
    } catch {
      toast({ title: "Copy failed", description: "Select the JSON and copy it manually.", variant: "destructive" });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{def.title}</DialogTitle>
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
            <pre className="rounded-lg border border-border bg-background/60 p-3 text-[11px] font-mono overflow-x-auto">{policyDoc}</pre>
            <Button variant="outline" size="sm" onClick={copyPolicy}>
              <Copy className="h-3.5 w-3.5 mr-1.5" /> Copy {def.policyLabel.toLowerCase()}
            </Button>
            <div className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-[11px] text-warning">
              {def.policyWarning}
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-3">
            {!preview ? (
              <p className="text-xs text-muted-foreground">Run the validation to preview the scope that will be issued.</p>
            ) : (
              <BindingValidationReport preview={preview} binding={binding} templateId={templateId} />
            )}
          </div>
        )}

        <DialogFooter className="flex-wrap gap-2">
          {step > 0 && <Button variant="ghost" onClick={() => setStep((s) => s - 1)}>Back</Button>}
          {step < 2 && <Button variant="outline" onClick={() => setStep((s) => s + 1)}>Next</Button>}
          <Button onClick={validate} disabled={busy !== null || requiredMissing} variant={step === 2 ? "outline" : "default"}>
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
