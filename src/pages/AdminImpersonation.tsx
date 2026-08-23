import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { edgeErrorMessage } from "@/lib/edge-error";
import { downloadCsv } from "@/lib/readiness-timeline";
import {
  parseBulkTargets,
  toImpersonationAuditCsv,
  filterImpersonationAudit,
  type ImpersonationAuditRow,
  type ImpersonationAuditFilters,
} from "@/lib/impersonation-audit";
import { CheckCircle2, Copy, Download, KeyRound, Loader2, Lock, ShieldCheck, XCircle } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

interface BulkRow {
  label: string;
  lab_service_account: string;
  project_id: string | null;
  ok: boolean;
  message: string;
  granted_permissions: string[];
  missing_permissions: string[];
  remediation?: string;
  retry?: { attempts: number; rate_limited: boolean; retry_after_seconds: number | null };
}

interface BulkReport {
  rows: BulkRow[];
  passed: number;
  failed: number;
  rate_limited: boolean;
  checked_at: string;
}

/**
 * Admin console for GCP impersonation governance: verify token-creator bindings
 * for many lab service accounts at once, and export the impersonation audit log.
 */
export default function AdminImpersonation() {
  const { isAdmin, roleLoading } = useAuth();
  const canManage = isAdmin && !roleLoading;

  const [targetsText, setTargetsText] = useState("");
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<BulkReport | null>(null);

  const [audit, setAudit] = useState<ImpersonationAuditRow[]>([]);
  const [auditLoading, setAuditLoading] = useState(true);
  const [actor, setActor] = useState("");
  const [target, setTarget] = useState("");
  const [actionType, setActionType] = useState<ImpersonationAuditFilters["action"]>("all");
  const [range, setRange] = useState<NonNullable<ImpersonationAuditFilters["range"]>>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const loadAudit = useCallback(async () => {
    setAuditLoading(true);
    const { data, error } = await supabase
      .from("admin_audit_logs")
      .select("id, created_at, actor_email, action, entity_label, entity_id, outcome, message, changes")
      .like("action", "gcp.impersonation%")
      .order("created_at", { ascending: false })
      .limit(1000);
    if (error) {
      toast.error("Unable to load impersonation audit", { description: error.message });
      setAudit([]);
    } else {
      setAudit((data ?? []) as unknown as ImpersonationAuditRow[]);
    }
    setAuditLoading(false);
  }, []);

  useEffect(() => { if (canManage) loadAudit(); }, [canManage, loadAudit]);

  // Prefill the bulk verifier from every GCP template that uses impersonation.
  const loadFromTemplates = async () => {
    const { data, error } = await supabase
      .from("access_templates")
      .select("name, provider, provider_config")
      .eq("provider", "gcp");
    if (error) return toast.error("Could not load GCP templates", { description: error.message });
    const lines = (data ?? [])
      .map((t) => {
        const cfg = (t.provider_config ?? {}) as Record<string, string>;
        const sa = (cfg.lab_service_account ?? "").trim();
        return sa ? `${t.name}, ${sa}, ${cfg.project_id ?? ""}` : null;
      })
      .filter(Boolean) as string[];
    if (lines.length === 0) return toast.info("No GCP template has a lab service account configured.");
    setTargetsText(lines.join("\n"));
    toast.success(`Loaded ${lines.length} lab service account(s).`);
  };

  const runBulk = async () => {
    const targets = parseBulkTargets(targetsText);
    if (targets.length === 0) return toast.error("Add at least one lab service account.");
    setRunning(true);
    try {
      const { data, error } = await supabase.functions.invoke("cloud-access-session", {
        body: { action: "gcp_bulk_verify", targets },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      setReport(data.report as BulkReport);
      const r = data.report as BulkReport;
      toast[r.failed === 0 ? "success" : "warning"](`${r.passed} passed · ${r.failed} failed`, {
        description: r.rate_limited ? "Google IAM rate-limited some checks — re-run failures shortly." : undefined,
      });
      loadAudit();
    } catch (e) {
      toast.error("Bulk verification failed", { description: await edgeErrorMessage(e) });
    } finally {
      setRunning(false);
    }
  };

  const filteredAudit = useMemo(
    () => filterImpersonationAudit(audit, { actor, target, action: actionType, range, from: from || null, to: to || null }),
    [audit, actor, target, actionType, range, from, to],
  );

  const exportAudit = () => {
    downloadCsv(toImpersonationAuditCsv(filteredAudit), `impersonation-audit-${Date.now()}.csv`);
    toast.success("CSV exported", { description: `${filteredAudit.length} impersonation event(s).` });
  };

  const exportBulk = () => {
    if (!report) return;
    const header = ["label", "lab_service_account", "project_id", "result", "granted", "missing", "message"];
    const rows = report.rows.map((r) => [
      r.label, r.lab_service_account, r.project_id ?? "", r.ok ? "pass" : "fail",
      r.granted_permissions.join(" "), r.missing_permissions.join(" "), r.message,
    ]);
    const esc = (v: string) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    downloadCsv([header, ...rows].map((r) => r.map(esc).join(",")).join("\n"), `impersonation-bulk-${Date.now()}.csv`);
  };

  if (!canManage) {
    return (
      <DashboardLayout>
        <EmptyState
          icon={Lock}
          title="Impersonation settings are admin-only"
          description="You do not have permission to view or modify IAM impersonation settings."
        />
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2">
            <KeyRound className="h-6 w-6 text-primary" /> Impersonation governance
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Verify <code className="font-mono">roles/iam.serviceAccountTokenCreator</code> across environments and audit
            every impersonation change.
          </p>
        </div>

        <Tabs defaultValue="bulk">
          <TabsList>
            <TabsTrigger value="bulk">Bulk verifier</TabsTrigger>
            <TabsTrigger value="audit">Audit log</TabsTrigger>
          </TabsList>

          <TabsContent value="bulk" className="space-y-4 pt-4">
            <div className="space-y-2">
              <Label className="text-xs">
                One lab service account per line — <code className="font-mono">label, service-account@project.iam.gserviceaccount.com, project-id</code>
              </Label>
              <Textarea
                rows={6}
                className="font-mono text-xs"
                placeholder={"prod, labs@prod.iam.gserviceaccount.com, prod-project\nstaging, labs@stg.iam.gserviceaccount.com, stg-project"}
                value={targetsText}
                onChange={(e) => setTargetsText(e.target.value)}
              />
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={runBulk} disabled={running}>
                  {running ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <ShieldCheck className="h-4 w-4 mr-1.5" />}
                  Verify all
                </Button>
                <Button size="sm" variant="outline" onClick={loadFromTemplates} disabled={running}>
                  Load from GCP templates
                </Button>
                {report && (
                  <Button size="sm" variant="outline" onClick={exportBulk}>
                    <Download className="h-4 w-4 mr-1.5" /> Export report CSV
                  </Button>
                )}
              </div>
            </div>

            {report && (
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="outline" className="text-success border-success/40 bg-success/10">{report.passed} pass</Badge>
                  <Badge variant="outline" className="text-destructive border-destructive/40 bg-destructive/10">{report.failed} fail</Badge>
                  <span>Checked {new Date(report.checked_at).toLocaleString()}</span>
                  {report.rate_limited && <span className="text-warning">Rate-limited by Google IAM on some checks</span>}
                </div>
                {report.rows.map((r) => (
                  <div
                    key={`${r.lab_service_account}-${r.label}`}
                    className={`rounded-lg border p-3 text-[11px] space-y-1.5 ${r.ok ? "border-success/40 bg-success/5" : "border-destructive/40 bg-destructive/5"}`}
                  >
                    <div className="flex items-center gap-2">
                      {r.ok ? <CheckCircle2 className="h-4 w-4 text-success" /> : <XCircle className="h-4 w-4 text-destructive" />}
                      <span className="font-medium">{r.label}</span>
                      {r.project_id && <Badge variant="outline">{r.project_id}</Badge>}
                      {r.retry?.rate_limited && <Badge variant="outline" className="text-warning border-warning/40">429</Badge>}
                    </div>
                    <p className="font-mono break-all">{r.lab_service_account}</p>
                    <p className="text-muted-foreground">{r.message}</p>
                    {r.remediation && (
                      <div className="space-y-1">
                        <pre className="rounded border border-border bg-background/60 p-2 font-mono overflow-x-auto">{r.remediation}</pre>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => navigator.clipboard.writeText(r.remediation!).then(() => toast.success("Grant command copied"))}
                        >
                          <Copy className="h-3.5 w-3.5 mr-1.5" /> Copy grant command
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </TabsContent>

          <TabsContent value="audit" className="space-y-4 pt-4">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Input placeholder="Filter by actor email…" value={actor} onChange={(e) => setActor(e.target.value)} />
              <Input placeholder="Target service account…" value={target} onChange={(e) => setTarget(e.target.value)} />
              <Select value={actionType} onValueChange={(v) => setActionType(v as ImpersonationAuditFilters["action"])}>
                <SelectTrigger><SelectValue placeholder="Action" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All actions</SelectItem>
                  <SelectItem value="gcp.impersonation.verify">Verify</SelectItem>
                  <SelectItem value="gcp.impersonation.test">Live test</SelectItem>
                  <SelectItem value="gcp.impersonation.bulk_verify">Bulk verify</SelectItem>
                  <SelectItem value="gcp.impersonation.updated">Config updated</SelectItem>
                </SelectContent>
              </Select>
              <Select value={range} onValueChange={(v) => setRange(v as typeof range)}>
                <SelectTrigger><SelectValue placeholder="Time range" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All time</SelectItem>
                  <SelectItem value="24h">Last 24 hours</SelectItem>
                  <SelectItem value="7d">Last 7 days</SelectItem>
                  <SelectItem value="30d">Last 30 days</SelectItem>
                  <SelectItem value="custom">Custom range…</SelectItem>
                </SelectContent>
              </Select>
              {range === "custom" && (
                <>
                  <Input type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
                  <Input type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" />
                </>
              )}
            </div>

            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={loadAudit} disabled={auditLoading}>
                {auditLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Refresh"}
              </Button>
              <Button size="sm" variant="outline" onClick={exportAudit} disabled={filteredAudit.length === 0}>
                <Download className="h-4 w-4 mr-1.5" /> Export CSV
              </Button>
            </div>

            {auditLoading ? (
              <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
            ) : filteredAudit.length === 0 ? (
              <EmptyState
                icon={ShieldCheck}
                title="No impersonation activity"
                description="No verify, live test or configuration change matches the current filters."
              />
            ) : (
              <div className="space-y-2">
                {filteredAudit.map((row) => (
                  <div key={row.id} className="rounded-lg border border-border bg-card/60 p-3 text-xs space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline">{row.action.replace("gcp.impersonation.", "")}</Badge>
                      <Badge
                        variant="outline"
                        className={row.outcome === "success" ? "text-success border-success/40 bg-success/10" : "text-destructive border-destructive/40 bg-destructive/10"}
                      >
                        {row.outcome}
                      </Badge>
                      <span className="text-muted-foreground">{new Date(row.created_at).toLocaleString()}</span>
                      <span>{row.actor_email ?? "unknown actor"}</span>
                    </div>
                    {row.changes?.lab_service_account && (
                      <p className="font-mono break-all">{String(row.changes.lab_service_account)}</p>
                    )}
                    {row.message && <p className="text-muted-foreground">{row.message}</p>}
                  </div>
                ))}
              </div>
            )}
          </TabsContent>
        </Tabs>
      </div>
    </DashboardLayout>
  );
}
