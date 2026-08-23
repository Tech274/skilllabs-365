/**
 * Provider Binding for VM lab templates.
 *
 * Two tabs: "Binding" edits the provider-specific configuration (grouped by
 * provider / network / image / credential / gateway / session), "Readiness"
 * shows the server-evaluated blockers and warnings. Nothing here talks to a
 * cloud API directly — the `vm-template-readiness` function owns validation so
 * the verdict is identical to the one provisioning enforces.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, ShieldAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";
import { readFunctionError } from "@/lib/function-error";
import {
  VM_BINDING_FIELDS,
  vmBindingReadinessSummary,
  type VmBindingIssue,
  type VmBindingProvider,
} from "@/lib/vm-template-binding";

const GROUP_LABELS: Record<string, string> = {
  provider: "Provider",
  network: "Network",
  image: "Image & size",
  credential: "Credentials",
  gateway: "Gateway",
  session: "Session limits",
};

const NO_ACCOUNT = "__none__";

export interface VmBindingLab {
  id: string;
  name: string;
  provider: string;
  provider_account_id: string | null;
}

export interface VmBindingAccountOption {
  id: string;
  provider: string;
  display_name: string;
  status: string;
}

interface ReadinessResult {
  ready: boolean;
  provider: string;
  binding_id: string | null;
  provider_account_id: string | null;
  provider_account_linked: boolean;
  blockers: VmBindingIssue[];
  warnings: VmBindingIssue[];
  effective_config: Record<string, unknown>;
  last_checked_at: string | null;
}

function isSupported(provider: string): provider is VmBindingProvider {
  return provider === "azure" || provider === "aws" || provider === "gcp";
}

export function VmBindingDialog({
  open,
  onOpenChange,
  lab,
  accounts,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lab: VmBindingLab | null;
  accounts: VmBindingAccountOption[];
}) {
  const provider = (lab && isSupported(lab.provider) ? lab.provider : "azure") as VmBindingProvider;
  const fields = useMemo(() => VM_BINDING_FIELDS[provider] ?? [], [provider]);

  const [config, setConfig] = useState<Record<string, string>>({});
  const [accountId, setAccountId] = useState<string>(NO_ACCOUNT);
  const [readiness, setReadiness] = useState<ReadinessResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoRecheck, setAutoRecheck] = useState(false);
  const [rechecking, setRechecking] = useState(false);

  /**
   * `evaluate` is the silent read used on open and while polling; `recheck` is
   * the explicit admin action, which also writes an audit entry.
   */
  const load = useCallback(async (mode: "evaluate" | "recheck" = "evaluate", quiet = false) => {
    if (!lab) return;
    if (quiet) setRechecking(true); else setLoading(true);
    setError(null);
    const { data, error: fnError } = await supabase.functions.invoke("vm-template-readiness", {
      body: { action: mode, lab_template_id: lab.id },
    });
    if (fnError) {
      setError(await readFunctionError(fnError, data));
      setLoading(false);
      setRechecking(false);
      return;
    }
    const result = data as ReadinessResult;
    setReadiness(result);
    setAccountId(result.provider_account_id ?? lab.provider_account_id ?? NO_ACCOUNT);
    const next: Record<string, string> = {};
    for (const field of VM_BINDING_FIELDS[(isSupported(result.provider) ? result.provider : provider)] ?? []) {
      const value = result.effective_config?.[field.key];
      next[field.key] = value === null || value === undefined ? "" : String(value);
    }
    setConfig(next);
    setLoading(false);
    setRechecking(false);
  }, [lab, provider]);

  useEffect(() => {
    if (open) void load("evaluate");
  }, [open, load]);

  // Automatic re-check: poll every 20s while the dialog is open and the binding
  // is still blocked, so an admin fixing cloud-side config sees it clear here.
  useEffect(() => {
    if (!open || !autoRecheck) return;
    const timer = setInterval(() => { void load("evaluate", true); }, 20_000);
    return () => clearInterval(timer);
  }, [open, autoRecheck, load]);

  const grouped = useMemo(() => {
    const map = new Map<string, typeof fields>();
    for (const field of fields) {
      const list = map.get(field.group) ?? [];
      list.push(field);
      map.set(field.group, list);
    }
    return [...map.entries()];
  }, [fields]);

  const summary = vmBindingReadinessSummary(readiness?.blockers, readiness?.warnings);
  const blockedFields = new Set((readiness?.blockers ?? []).map((b) => b.field));

  const save = async () => {
    if (!lab) return;
    setSaving(true);
    setError(null);
    const payloadConfig: Record<string, string> = {};
    for (const [key, value] of Object.entries(config)) payloadConfig[key] = value.trim();

    const { data, error: fnError } = await supabase.functions.invoke("vm-template-readiness", {
      body: {
        action: "save",
        lab_template_id: lab.id,
        provider,
        provider_account_id: accountId === NO_ACCOUNT ? null : accountId,
        config: payloadConfig,
      },
    });
    setSaving(false);
    if (fnError) {
      const message = await readFunctionError(fnError, data);
      setError(message);
      toast({ title: "Binding not saved", description: message, variant: "destructive" });
      return;
    }
    const result = data as ReadinessResult;
    setReadiness(result);
    toast({
      title: result.ready ? "Binding ready" : "Binding saved with blockers",
      description: result.ready
        ? "All required fields are set — learners can launch this lab."
        : `${result.blockers.length} item(s) still need attention on the Readiness tab.`,
      variant: result.ready ? undefined : "destructive",
    });
  };

  const providerAccounts = accounts.filter((a) => a.provider === provider);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Provider Binding — {lab?.name}</DialogTitle>
          <DialogDescription>
            Configure what this VM lab needs before a learner can launch it. Blank fields inherit the
            linked resource provider defaults.
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <Tabs defaultValue="binding" className="py-2">
            <TabsList>
              <TabsTrigger value="binding">Binding</TabsTrigger>
              <TabsTrigger value="readiness" className="gap-2">
                Readiness
                {readiness && (
                  <span className={cn(
                    "rounded-full px-1.5 text-[10px] font-medium",
                    summary.tone === "success" && "bg-success/10 text-success",
                    summary.tone === "warning" && "bg-warning/10 text-warning",
                    summary.tone === "destructive" && "bg-destructive/10 text-destructive",
                  )}>
                    {summary.blockerCount || summary.warningCount || "OK"}
                  </span>
                )}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="binding" className="space-y-5 pt-4">
              <div className="space-y-2">
                <Label>Resource provider account</Label>
                <Select value={accountId} onValueChange={setAccountId}>
                  <SelectTrigger><SelectValue placeholder="Select an account" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_ACCOUNT}>None (blocked)</SelectItem>
                    {providerAccounts.map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        {a.display_name}{a.status !== "active" ? ` — ${a.status}` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">
                  Credentials stay in Admin → Resource Providers; the binding only references the account.
                </p>
              </div>

              {grouped.map(([group, groupFields]) => (
                <div key={group} className="space-y-3">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {GROUP_LABELS[group] ?? group}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {groupFields.map((field) => (
                      <div key={field.key} className="space-y-1.5">
                        <Label htmlFor={`bind-${field.key}`} className="text-xs">
                          {field.label}
                          {field.required && <span className="text-destructive"> *</span>}
                        </Label>
                        <Input
                          id={`bind-${field.key}`}
                          value={config[field.key] ?? ""}
                          placeholder={field.placeholder}
                          onChange={(e) => setConfig((c) => ({ ...c, [field.key]: e.target.value }))}
                          className={cn(blockedFields.has(field.key) && "border-destructive/60")}
                        />
                        {field.hint && <p className="text-[11px] text-muted-foreground">{field.hint}</p>}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </TabsContent>

            <TabsContent value="readiness" className="space-y-4 pt-4">
              <div className="rounded-lg border border-border p-4 space-y-2">
                <div className="flex items-center gap-2">
                  {summary.tone === "success"
                    ? <CheckCircle2 className="h-4 w-4 text-success" />
                    : summary.tone === "warning"
                      ? <AlertTriangle className="h-4 w-4 text-warning" />
                      : <ShieldAlert className="h-4 w-4 text-destructive" />}
                  <span className="text-sm font-medium text-foreground">{summary.label}</span>
                  <div className="ml-auto flex items-center gap-3">
                    <Label htmlFor="auto-recheck" className="flex items-center gap-2 text-[11px] text-muted-foreground">
                      <Switch id="auto-recheck" checked={autoRecheck} onCheckedChange={setAutoRecheck} />
                      Auto re-check
                    </Label>
                    <Button
                      variant="ghost" size="sm" className="gap-2"
                      disabled={rechecking}
                      onClick={() => void load("recheck", true)}
                    >
                      {rechecking
                        ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        : <RefreshCw className="h-3.5 w-3.5" />} Re-check
                    </Button>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{summary.description}</p>
                {readiness?.last_checked_at && (
                  <p className="text-[11px] text-muted-foreground">
                    Last checked {new Date(readiness.last_checked_at).toLocaleString()}
                  </p>
                )}
              </div>

              {(readiness?.blockers ?? []).length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold uppercase tracking-wide text-destructive">Blockers</p>
                  {readiness!.blockers.map((b, i) => (
                    <div key={`${b.field}-${i}`} className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
                      <Badge variant="outline" className="text-[10px] font-mono mb-1">{b.field}</Badge>
                      <p className="text-xs text-foreground">{b.message}</p>
                    </div>
                  ))}
                </div>
              )}

              {(readiness?.warnings ?? []).length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold uppercase tracking-wide text-warning">Warnings</p>
                  {readiness!.warnings.map((w, i) => (
                    <div key={`${w.field}-${i}`} className="rounded-lg border border-warning/30 bg-warning/5 p-3">
                      <Badge variant="outline" className="text-[10px] font-mono mb-1">{w.field}</Badge>
                      <p className="text-xs text-foreground">{w.message}</p>
                    </div>
                  ))}
                </div>
              )}

              {readiness && readiness.blockers.length === 0 && readiness.warnings.length === 0 && (
                <p className="text-xs text-muted-foreground">Nothing to fix — this binding is fully configured.</p>
              )}
            </TabsContent>
          </Tabs>
        )}

        {error && <p className="text-xs text-destructive">{error}</p>}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
          <Button onClick={save} disabled={saving || loading} className="gap-2">
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Save binding
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
