import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { motion } from "framer-motion";
import {
  ArrowLeft, Trash2, Archive, CheckCircle2, Plus, Clock, CreditCard,
  Calendar, Cloud, Layers, Users as UsersIcon, BarChart3, UserPlus, X, KeyRound, TicketCheck, BookOpen,
} from "lucide-react";

import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DesktopLabSelect } from "@/components/DesktopLabSelect";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";
import {
  PROVIDER_META, TEMPLATE_STATUS_STYLE, SESSION_STATUS_STYLE, formatDuration, formatCredit, bindingFieldsFor,
  type AccessTemplate, type TemplateBatch, type TemplateWorkspaceBatch, type CloudProvider,
  type AccessSession, type TemplateAssignment,
  bindingSaveBlockers, publishReadinessBlockers,
} from "@/lib/cloud-access";
import { CloudBindingWizard } from "@/components/CloudBindingWizard";
import { BindingValidationReport } from "@/components/BindingValidationReport";
import { wizardFor } from "@/lib/binding-wizard";
import { SeatUsagePanel } from "@/components/SeatUsagePanel";
import { NotionGuideManager } from "@/components/NotionGuideManager";

const emptyBatch = { name: "", start_date: "", end_date: "", credit_allocation: 0, session_duration_override: null as number | null };
const emptyWsBatch = { name: "", start_date: "", end_date: "", shared_credit_pool: 0 };

/** Mirrors the server-side preview returned by cloud-access-session#preview_binding. */
interface BindingPreview {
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



interface Profile { user_id: string; display_name: string | null; email: string | null; azure_object_id: string | null; gcp_principal_email: string | null; }

export default function AccessTemplateDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();

  const [tpl, setTpl] = useState<AccessTemplate | null>(null);
  const [binding, setBinding] = useState<Record<string, string>>({});
  const [savingBinding, setSavingBinding] = useState(false);
  const [bindingErrors, setBindingErrors] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<BindingPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);


  const [loading, setLoading] = useState(true);
  const [batches, setBatches] = useState<TemplateBatch[]>([]);
  const [wsBatches, setWsBatches] = useState<TemplateWorkspaceBatch[]>([]);
  const [sessions, setSessions] = useState<AccessSession[]>([]);
  const [assignments, setAssignments] = useState<TemplateAssignment[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);

  const [batchDialog, setBatchDialog] = useState(false);
  const [batchDraft, setBatchDraft] = useState(emptyBatch);
  const [wsDialog, setWsDialog] = useState(false);
  const [wsDraft, setWsDraft] = useState(emptyWsBatch);
  const [assignDialog, setAssignDialog] = useState(false);
  const [assignUserId, setAssignUserId] = useState<string>("");
  const [assignAzureObjectId, setAssignAzureObjectId] = useState<string>("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [accounts, setAccounts] = useState<{ id: string; display_name: string; provider: string; status: string; is_default: boolean }[]>([]);

  const fetchAll = async () => {
    if (!id) return;
    setLoading(true);
    const [tplRes, bRes, wbRes, sRes, aRes, pRes] = await Promise.all([
      supabase.from("access_templates").select("*").eq("id", id).maybeSingle(),
      supabase.from("template_batches").select("*").eq("template_id", id).order("created_at", { ascending: false }),
      supabase.from("template_workspace_batches").select("*").eq("template_id", id).order("created_at", { ascending: false }),
      supabase.from("access_sessions").select("*").eq("template_id", id).order("started_at", { ascending: false }).limit(100),
      supabase.from("template_assignments").select("*").eq("template_id", id).is("revoked_at", null),
      supabase.from("profiles").select("user_id, display_name, email, azure_object_id, gcp_principal_email").limit(500),
    ]);
    const { data: accRows } = await supabase
      .from("cloud_provider_accounts")
      .select("id, display_name, provider, status, is_default")
      .order("display_name");
    setAccounts(accRows || []);
    setTpl(tplRes.data || null);
    setBatches(bRes.data || []);
    setWsBatches(wbRes.data || []);
    setSessions(sRes.data || []);
    setAssignments(aRes.data || []);
    setProfiles(pRes.data || []);
    setLoading(false);
  };

  useEffect(() => { fetchAll(); }, [id]);

  useEffect(() => {
    if (!tpl) return;
    const cfg = (tpl.provider_config ?? {}) as Record<string, unknown>;
    setBinding(Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, String(v ?? "")])));
  }, [tpl]);

  const meta = tpl ? PROVIDER_META[tpl.provider as CloudProvider] : null;

  /** Best-effort admin audit entry (service-role write happens in the edge function). */
  const recordAdminEvent = async (payload: Record<string, unknown>) => {
    await supabase.functions.invoke("readiness-admin", {
      body: { action: "record_template_event", template_id: id, ...payload },
    }).catch(() => undefined);
  };

  const updateStatus = async (status: "draft" | "published" | "archived") => {
    if (!id || !tpl) return;

    // Publish readiness gate: never let a template with an incomplete provider
    // binding become visible/launchable. Draft + archive stay unrestricted.
    if (status === "published") {
      const blockers = publishReadinessBlockers(tpl.provider, binding);
      if (blockers.length > 0) {
        setBindingErrors(Object.fromEntries(blockers.map((b) => [b.field, b.message])));
        await recordAdminEvent({
          event: "publish_blocked",
          blockers,
          missing_fields: blockers.map((b) => b.field),
        });
        return toast({
          title: "Cannot publish — binding incomplete",
          description: `Missing or invalid: ${blockers.map((b) => b.field).join(", ")}. ${blockers.map((b) => b.message).join(" ")}`,
          variant: "destructive",
        });
      }
    }

    const previous = tpl.status;
    const { error } = await supabase.from("access_templates").update({ status }).eq("id", id);
    if (error) {
      // Server-side guard (DB trigger) rejected the publish.
      const missing = /TEMPLATE_PUBLISH_BLOCKED[^:]*:\s*(.*)/.exec(error.message)?.[1];
      await recordAdminEvent({ event: "publish_blocked", server_message: error.message });
      return toast({
        title: missing ? "Cannot publish — binding incomplete" : "Failed",
        description: missing ?? error.message,
        variant: "destructive",
      });
    }
    await recordAdminEvent({ event: "status_changed", from: previous, to: status });
    toast({ title: `Template ${status}` });
    fetchAll();
  };

  const setProviderAccount = async (value: string) => {
    if (!id) return;
    const provider_account_id = value === "default" ? null : value;
    const { error } = await supabase.from("access_templates").update({ provider_account_id }).eq("id", id);
    if (error) return toast({ title: "Failed", description: error.message, variant: "destructive" });
    toast({ title: "Resource provider updated" });
    fetchAll();
  };

  const toggleField = async (field: "self_enroll" | "refresh_allowed", value: boolean) => {
    if (!id) return;
    const { error } = await supabase.from("access_templates").update({ [field]: value }).eq("id", id);
    if (error) return toast({ title: "Failed", description: error.message, variant: "destructive" });
    if (field === "self_enroll") {
      await recordAdminEvent({ event: "self_enroll_changed", from: tpl?.self_enroll ?? null, to: value });
      toast({
        title: value ? "Self-enroll enabled" : "Self-enroll disabled",
        description: value
          ? "Every signed-in user can now see and launch this template once it is published."
          : "Only explicitly assigned users can see this template.",
        variant: value ? "destructive" : undefined,
      });
    }
    fetchAll();
  };

  // Admin-defined total session pool for this public cloud template.
  const [quotaDraft, setQuotaDraft] = useState<string>("");
  const [savingQuota, setSavingQuota] = useState(false);

  useEffect(() => {
    setQuotaDraft(tpl?.max_sessions == null ? "" : String(tpl.max_sessions));
  }, [tpl?.max_sessions]);

  const saveQuota = async (opts: { resetUsed?: boolean } = {}) => {
    if (!id || !tpl) return;
    const trimmed = quotaDraft.trim();
    const max_sessions = trimmed === "" ? null : Number(trimmed);
    if (max_sessions !== null && (!Number.isInteger(max_sessions) || max_sessions < 1)) {
      return toast({ title: "Enter a whole number of sessions (or leave blank for unlimited).", variant: "destructive" });
    }
    setSavingQuota(true);
    const patch: { max_sessions: number | null; sessions_used?: number } = { max_sessions };
    if (opts.resetUsed) patch.sessions_used = 0;
    const { error } = await supabase.from("access_templates").update(patch).eq("id", id);
    setSavingQuota(false);
    if (error) return toast({ title: "Failed", description: error.message, variant: "destructive" });
    await recordAdminEvent({ event: "session_quota_changed", from: tpl.max_sessions, to: max_sessions });
    // Ledger entry so the seat audit trail explains manual admin changes too.
    await supabase.rpc("record_template_seat_admin_event", {
      _template_id: id,
      _event_type: opts.resetUsed ? "reset" : "quota_changed",
      _reason: opts.resetUsed
        ? "Used counter reset by admin"
        : `Total sessions set to ${max_sessions ?? "unlimited"}`,
    });
    toast({
      title: opts.resetUsed ? "Session quota saved and counter reset" : "Session quota saved",
      description: max_sessions === null ? "Unlimited sessions." : `${max_sessions} sessions allowed in total.`,
    });
    fetchAll();
  };



  const saveBinding = async () => {
    if (!id || !tpl) return;
    // Never persist a binding that could not mint credentials (GCP needs a
    // project plus at least one access method).
    const blockers = bindingSaveBlockers(tpl.provider, binding);
    setBindingErrors(Object.fromEntries(blockers.map((b) => [b.field, b.message])));
    if (blockers.length > 0) {
      return toast({
        title: "Fix the binding before saving",
        description: blockers.map((b) => b.message).join(" "),
        variant: "destructive",
      });
    }
    setSavingBinding(true);
    const before = (tpl.provider_config ?? {}) as Record<string, unknown>;
    const provider_config = Object.fromEntries(
      Object.entries(binding).filter(([, v]) => v && v.trim()),
    );
    const { error } = await supabase.from("access_templates").update({ provider_config }).eq("id", id);
    if (error) {
      setSavingBinding(false);
      return toast({ title: "Failed to save binding", description: error.message, variant: "destructive" });
    }
    // Audit who changed which access method fields, and when.
    await supabase.functions.invoke("readiness-admin", {
      body: { action: "record_binding_change", template_id: id, before, after: provider_config },
    }).catch(() => undefined);
    setSavingBinding(false);
    toast({ title: "Access binding saved" });
    fetchAll();
  };

  /** Ask the orchestrator to validate the binding and describe the scope it would issue. */
  const previewBinding = async () => {
    if (!tpl) return;
    setPreviewing(true);
    try {
      const { data, error } = await supabase.functions.invoke("cloud-access-session", {
        body: { action: "preview_binding", provider: tpl.provider, binding, template_id: tpl.id },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      setPreview(data.preview as BindingPreview);
    } catch (e) {
      toast({ title: "Could not validate binding", description: e instanceof Error ? e.message : "Unknown error", variant: "destructive" });
    } finally {
      setPreviewing(false);
    }
  };



  const deleteTemplate = async () => {
    if (!id) return;
    const { error } = await supabase.from("access_templates").delete().eq("id", id);
    if (error) return toast({ title: "Failed", description: error.message, variant: "destructive" });
    toast({ title: "Template deleted" });
    navigate("/admin/access-catalogue");
  };

  const saveBatch = async () => {
    if (!id || !batchDraft.name.trim()) return toast({ title: "Batch name required", variant: "destructive" });
    const { data: { user } } = await supabase.auth.getUser();
    const { error } = await supabase.from("template_batches").insert({
      template_id: id,
      name: batchDraft.name,
      start_date: batchDraft.start_date || null,
      end_date: batchDraft.end_date || null,
      credit_allocation: batchDraft.credit_allocation,
      session_duration_override: batchDraft.session_duration_override,
      created_by: user?.id,
    });
    if (error) return toast({ title: "Failed", description: error.message, variant: "destructive" });
    toast({ title: "Batch created" });
    setBatchDialog(false);
    setBatchDraft(emptyBatch);
    fetchAll();
  };

  const togglePublishBatch = async (b: TemplateBatch) => {
    await supabase.from("template_batches").update({ published: !b.published }).eq("id", b.id);
    fetchAll();
  };
  const deleteBatch = async (bid: string) => {
    await supabase.from("template_batches").delete().eq("id", bid);
    fetchAll();
  };

  const saveWsBatch = async () => {
    if (!id || !wsDraft.name.trim()) return toast({ title: "Name required", variant: "destructive" });
    const { data: { user } } = await supabase.auth.getUser();
    const { error } = await supabase.from("template_workspace_batches").insert({
      template_id: id,
      name: wsDraft.name,
      start_date: wsDraft.start_date || null,
      end_date: wsDraft.end_date || null,
      shared_credit_pool: wsDraft.shared_credit_pool,
      created_by: user?.id,
    });
    if (error) return toast({ title: "Failed", description: error.message, variant: "destructive" });
    setWsDialog(false);
    setWsDraft(emptyWsBatch);
    fetchAll();
  };

  const togglePublishWs = async (b: TemplateWorkspaceBatch) => {
    await supabase.from("template_workspace_batches").update({ published: !b.published }).eq("id", b.id);
    fetchAll();
  };
  const deleteWs = async (bid: string) => {
    await supabase.from("template_workspace_batches").delete().eq("id", bid);
    fetchAll();
  };

  const addAssignment = async () => {
    if (!id || !assignUserId || !tpl) return;
    const isAzure = tpl.provider === "azure";
    const objectId = assignAzureObjectId.trim();

    if (isAzure && !objectId) {
      return toast({
        title: "Azure Object ID required",
        description: "Set the learner's Entra ID object ID before enabling Azure access.",
        variant: "destructive",
      });
    }

    if (isAzure) {
      const { error: profileError } = await supabase
        .from("profiles")
        .update({ azure_object_id: objectId })
        .eq("user_id", assignUserId);
      if (profileError) {
        return toast({ title: "Failed to save Azure identity", description: profileError.message, variant: "destructive" });
      }
    }

    const { data: { user } } = await supabase.auth.getUser();
    const { error } = await supabase.from("template_assignments").insert({
      template_id: id,
      assignee_type: "user",
      assignee_id: assignUserId,
      granted_by: user?.id,
    });
    if (error) {
      const azureBlocked = error.message?.includes("AZURE_OBJECT_ID_REQUIRED");
      return toast({
        title: azureBlocked ? "Azure Object ID required" : "Failed",
        description: azureBlocked
          ? "Set the learner's Entra ID object ID before enabling Azure access."
          : error.message,
        variant: "destructive",
      });
    }
    toast({ title: "User assigned" });
    setAssignDialog(false);
    setAssignUserId("");
    setAssignAzureObjectId("");
    fetchAll();
  };

  const removeAssignment = async (aid: string) => {
    await supabase.from("template_assignments").update({ revoked_at: new Date().toISOString() }).eq("id", aid);
    fetchAll();
  };

  if (loading) {
    return <DashboardLayout><div className="p-8 text-sm text-muted-foreground">Loading template...</div></DashboardLayout>;
  }
  if (!tpl || !meta) {
    return <DashboardLayout><div className="p-8"><EmptyState icon={Cloud} title="Template not found" description="It may have been deleted or you no longer have access." /></div></DashboardLayout>;
  }

  const profileFor = (uid: string | null) => profiles.find((p) => p.user_id === uid);
  const stats = {
    total: sessions.length,
    active: sessions.filter((s) => s.status === "active").length,
    expired: sessions.filter((s) => s.status === "expired").length,
    refreshed: sessions.reduce((a, s) => a + (s.refresh_count || 0), 0),
    creditUsed: sessions.reduce((a, s) => a + Number(s.credit_consumed || 0), 0),
  };

  return (
    <DashboardLayout>
      <div className="px-3 sm:px-4 py-4 sm:py-6 space-y-6 max-w-[1600px] mx-auto w-full">
        <button onClick={() => navigate("/admin/access-catalogue")} className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1">
          <ArrowLeft className="h-3 w-3" /> Machine Catalogue
        </button>

        <motion.header
          initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
          className={`rounded-xl border ${meta.bg} p-5 sm:p-6`}
        >
          <div className="flex flex-col lg:flex-row lg:items-start gap-4">
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className={`text-xs font-mono font-semibold uppercase tracking-wider ${meta.color}`}>{meta.label}</span>
                <Badge variant="outline" className={TEMPLATE_STATUS_STYLE[tpl.status]}>{tpl.status}</Badge>
                {tpl.self_enroll && <Badge variant="outline" className="bg-primary/10 text-primary border-primary/30">self-enroll</Badge>}
              </div>
              <h1 className="text-2xl sm:text-3xl font-semibold text-foreground mt-1">{tpl.name}</h1>
              <p className="text-sm text-muted-foreground mt-2 max-w-3xl">{tpl.description || meta.tagline}</p>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4">
                <Stat icon={Clock} label="Validity" value={`${tpl.validity_days}d`} />
                <Stat icon={CreditCard} label="Credit" value={formatCredit(tpl.credit_limit)} />
                <Stat icon={Calendar} label="Session" value={formatDuration(tpl.session_duration_minutes)} />
                <Stat icon={Cloud} label="Region" value={tpl.region || "—"} />
              </div>
            </div>
            <div className="flex flex-col gap-2 lg:w-48">
              {tpl.status !== "published" && (
                <Button onClick={() => updateStatus("published")} className="w-full">
                  <CheckCircle2 className="h-4 w-4 mr-1.5" /> Publish
                </Button>
              )}
              {tpl.status === "published" && (
                <Button variant="outline" onClick={() => updateStatus("draft")} className="w-full">
                  Unpublish (draft)
                </Button>
              )}
              {tpl.status !== "archived" && (
                <Button variant="outline" onClick={() => updateStatus("archived")} className="w-full">
                  <Archive className="h-4 w-4 mr-1.5" /> Archive
                </Button>
              )}
              <Button variant="destructive" onClick={() => setDeleteOpen(true)} className="w-full">
                <Trash2 className="h-4 w-4 mr-1.5" /> Delete
              </Button>
              <div className="pt-3 mt-2 border-t border-border/40 space-y-1.5">
                <Label className="text-[11px] text-muted-foreground">Resource provider account</Label>
                <Select
                  value={tpl.provider_account_id ?? "default"}
                  onValueChange={setProviderAccount}
                >
                  <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="default">Provider default</SelectItem>
                    {accounts.filter((a) => a.provider === tpl.provider).map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        {a.display_name}{a.status !== "active" ? " (disabled)" : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <DesktopLabSelect
                templateId={tpl.id}
                value={tpl.desktop_lab_template_id}
                onChanged={(v) => setTpl({ ...tpl, desktop_lab_template_id: v })}
              />
              <div className="rounded-lg border border-border/60 bg-muted/20 p-2 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-[11px] text-muted-foreground">
                    Self-enroll <span className="text-warning">(open access)</span>
                  </Label>
                  <Switch checked={tpl.self_enroll} onCheckedChange={(v) => toggleField("self_enroll", v)} />
                </div>
                <p className={`text-[10px] leading-snug ${tpl.self_enroll ? "text-destructive" : "text-muted-foreground"}`}>
                  {tpl.self_enroll
                    ? "On: once published, every signed-in user can see and launch this template without an assignment."
                    : "Off (recommended): only explicitly assigned users can see and launch this template."}
                </p>
              </div>

              <div className="flex items-center justify-between">
                <Label className="text-[11px] text-muted-foreground">Refresh allowed</Label>
                <Switch checked={tpl.refresh_allowed} onCheckedChange={(v) => toggleField("refresh_allowed", v)} />
              </div>

              <div className="rounded-lg border border-border/60 bg-muted/20 p-2 space-y-1.5">
                <Label className="text-[11px] text-muted-foreground">Total sessions allowed</Label>
                <Input
                  type="number"
                  min={1}
                  placeholder="Unlimited"
                  className="h-8 text-xs"
                  value={quotaDraft}
                  onChange={(e) => setQuotaDraft(e.target.value)}
                />
                <p className="text-[10px] leading-snug text-muted-foreground">
                  {tpl.sessions_used ?? 0} used
                  {tpl.max_sessions ? ` of ${tpl.max_sessions}` : " · unlimited"}. When the pool runs out the
                  template is archived automatically and learners can no longer launch it.
                </p>
                <div className="flex gap-1.5">
                  <Button size="sm" className="h-7 text-[11px] flex-1" disabled={savingQuota} onClick={() => saveQuota()}>
                    Save
                  </Button>
                  <Button
                    size="sm" variant="outline" className="h-7 text-[11px] flex-1"
                    disabled={savingQuota || (tpl.sessions_used ?? 0) === 0}
                    onClick={() => saveQuota({ resetUsed: true })}
                  >
                    Reset used
                  </Button>
                </div>
              </div>
            </div>

          </div>
        </motion.header>

        <Tabs defaultValue="batch" className="w-full">
          <TabsList className="w-full justify-start overflow-x-auto">
            <TabsTrigger value="batch">Batch ({batches.length})</TabsTrigger>
            <TabsTrigger value="assignments">Assignments ({assignments.length})</TabsTrigger>
            <TabsTrigger value="workspace">Workspace Batch ({wsBatches.length})</TabsTrigger>
            <TabsTrigger value="binding"><KeyRound className="h-3.5 w-3.5 mr-1" />Access Binding</TabsTrigger>
            <TabsTrigger value="seats"><TicketCheck className="h-3.5 w-3.5 mr-1" />Seat Usage</TabsTrigger>
            <TabsTrigger value="guide"><BookOpen className="h-3.5 w-3.5 mr-1" />Guide</TabsTrigger>
            <TabsTrigger value="reports"><BarChart3 className="h-3.5 w-3.5 mr-1" />Reports</TabsTrigger>
          </TabsList>

          {/* GUIDED CONTENT TAB */}
          <TabsContent value="guide" className="mt-4">
            <NotionGuideManager accessTemplateId={tpl.id} />
          </TabsContent>

          {/* ACCESS BINDING TAB */}
          <TabsContent value="binding" className="mt-4">
            <div className="rounded-xl border border-border bg-card p-5 space-y-4 max-w-2xl">
              <div>
                <h3 className="text-sm font-semibold text-foreground">
                  {meta.label} access binding
                </h3>
                <p className="text-xs text-muted-foreground mt-1">
                  The platform orchestrates every session: it authenticates to {meta.label} with the linked resource
                  provider account, issues time-boxed credentials scoped by these settings, and revokes them when the
                  session ends. Blank fields inherit the resource provider account defaults.
                </p>
              </div>
              {bindingFieldsFor(tpl.provider).map((f) => (
                <div key={f.key} className="space-y-1">
                  <Label className="text-xs">{f.label}</Label>
                  <Input
                    value={binding[f.key] ?? ""}
                    placeholder={f.placeholder}
                    onChange={(e) => setBinding((b) => ({ ...b, [f.key]: e.target.value }))}
                  />
                  {bindingErrors[f.key] && (
                    <p className="text-[11px] text-destructive">{bindingErrors[f.key]}</p>
                  )}
                  {f.hint && <p className="text-[11px] text-muted-foreground">{f.hint}</p>}
                </div>
              ))}
              {bindingErrors.gcp_access_method && (
                <p className="text-xs text-destructive">{bindingErrors.gcp_access_method}</p>
              )}
              <div className="flex justify-end gap-2 flex-wrap">
                {wizardFor(tpl.provider) && (
                  <Button variant="secondary" onClick={() => setWizardOpen(true)}>
                    <KeyRound className="h-4 w-4 mr-1.5" /> Guided {PROVIDER_META[tpl.provider as CloudProvider]?.label ?? tpl.provider} setup
                  </Button>
                )}
                <Button variant="outline" onClick={previewBinding} disabled={previewing}>
                  {previewing ? "Validating..." : "Validate & preview scope"}
                </Button>
                <Button onClick={saveBinding} disabled={savingBinding}>
                  {savingBinding ? "Saving..." : "Save binding"}
                </Button>
              </div>


              {preview && (
                <BindingValidationReport preview={preview} binding={binding} templateId={tpl.id} />
              )}
            </div>
            {wizardFor(tpl.provider) && (
              <CloudBindingWizard
                open={wizardOpen}
                onOpenChange={setWizardOpen}
                provider={tpl.provider}
                templateId={tpl.id}
                initial={binding}
                onSaved={() => fetchAll()}
              />
            )}
          </TabsContent>



          {/* BATCH TAB */}
          <TabsContent value="batch" className="mt-4">
            <div className="flex justify-end mb-3">
              <Button onClick={() => setBatchDialog(true)}><Plus className="h-4 w-4 mr-1.5" /> Add Batch</Button>
            </div>
            {batches.length === 0 ? (
              <EmptyState icon={Layers} title="No batches yet" description="Create a batch to assign this template to a cohort of users with shared dates and credits." />
            ) : (
              <div className="rounded-xl border border-border bg-card overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Batch Name</TableHead>
                      <TableHead>Start</TableHead>
                      <TableHead>End</TableHead>
                      <TableHead>Credit</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {batches.map((b) => (
                      <TableRow key={b.id}>
                        <TableCell className="font-medium">{b.name}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{b.start_date || "—"}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{b.end_date || "—"}</TableCell>
                        <TableCell className="text-xs">{formatCredit(b.credit_allocation)}</TableCell>
                        <TableCell>
                          <Badge variant="outline" className={b.published ? "bg-success/10 text-success border-success/30" : "bg-muted text-muted-foreground"}>
                            {b.published ? "published" : "draft"}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          <Button variant="ghost" size="sm" onClick={() => togglePublishBatch(b)}>
                            {b.published ? "Unpublish" : "Publish"}
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => deleteBatch(b.id)} className="text-destructive">
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </TabsContent>

          {/* ASSIGNMENTS TAB */}
          <TabsContent value="assignments" className="mt-4">
            <div className="flex justify-end mb-3">
              <Button onClick={() => setAssignDialog(true)}><UserPlus className="h-4 w-4 mr-1.5" /> Assign User</Button>
            </div>
            {assignments.length === 0 ? (
              <EmptyState icon={UsersIcon} title="No assignments" description="Assign users directly, or enable self-enroll on the template header for any signed-in user to access." />
            ) : (
              <div className="rounded-xl border border-border bg-card overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Type</TableHead>
                      <TableHead>User / Org</TableHead>
                      {tpl.provider === "azure" && <TableHead>Azure Identity</TableHead>}
                      {tpl.provider === "gcp" && <TableHead>GCP Identity</TableHead>}
                      <TableHead>Granted</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {assignments.map((a) => {
                      const p = profileFor(a.assignee_id);
                      return (
                        <TableRow key={a.id}>
                          <TableCell><Badge variant="outline">{a.assignee_type}</Badge></TableCell>
                          <TableCell className="text-sm">{p?.display_name || p?.email || a.assignee_id?.slice(0, 8) || "—"}</TableCell>
                          {tpl.provider === "azure" && (
                            <TableCell>
                              {p?.azure_object_id ? (
                                <Badge variant="outline" className="bg-success/10 text-success border-success/30 gap-1">
                                  <CheckCircle2 className="h-3 w-3" /> Ready
                                </Badge>
                              ) : (
                                <Badge variant="outline" className="bg-destructive/10 text-destructive border-destructive/30">
                                  Missing Object ID
                                </Badge>
                              )}
                            </TableCell>
                          )}
                          <TableCell className="text-xs text-muted-foreground">{new Date(a.granted_at).toLocaleDateString()}</TableCell>
                          <TableCell className="text-right">
                            <Button variant="ghost" size="sm" onClick={() => removeAssignment(a.id)} className="text-destructive">
                              <X className="h-3.5 w-3.5" /> Revoke
                            </Button>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </TabsContent>

          {/* WORKSPACE TAB */}
          <TabsContent value="workspace" className="mt-4">
            <div className="flex justify-end mb-3">
              <Button onClick={() => setWsDialog(true)}><Plus className="h-4 w-4 mr-1.5" /> Add Workspace Batch</Button>
            </div>
            {wsBatches.length === 0 ? (
              <EmptyState icon={UsersIcon} title="No workspace batches" description="Workspace batches share a credit pool across a team or organization." />
            ) : (
              <div className="rounded-xl border border-border bg-card overflow-hidden">
                <Table>
                  <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Start</TableHead><TableHead>End</TableHead><TableHead>Shared Pool</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Actions</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {wsBatches.map((b) => (
                      <TableRow key={b.id}>
                        <TableCell className="font-medium">{b.name}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{b.start_date || "—"}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{b.end_date || "—"}</TableCell>
                        <TableCell className="text-xs">{formatCredit(b.shared_credit_pool)}</TableCell>
                        <TableCell>
                          <Badge variant="outline" className={b.published ? "bg-success/10 text-success border-success/30" : "bg-muted text-muted-foreground"}>
                            {b.published ? "published" : "draft"}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          <Button variant="ghost" size="sm" onClick={() => togglePublishWs(b)}>{b.published ? "Unpublish" : "Publish"}</Button>
                          <Button variant="ghost" size="sm" onClick={() => deleteWs(b.id)} className="text-destructive">
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </TabsContent>

          {/* REPORTS TAB */}
          {/* SEAT USAGE TAB */}
          <TabsContent value="seats" className="mt-4">
            <SeatUsagePanel
              template={tpl}
              learnerNames={Object.fromEntries(
                profiles.map((p) => [p.user_id, p.display_name || p.email || p.user_id.slice(0, 8)]),
              )}
              onChanged={fetchAll}
            />
          </TabsContent>

          <TabsContent value="reports" className="mt-4 space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
              <ReportTile label="Sessions" value={stats.total} />
              <ReportTile label="Active" value={stats.active} accent="text-success" />
              <ReportTile label="Expired" value={stats.expired} accent="text-warning" />
              <ReportTile label="Refreshes" value={stats.refreshed} />
              <ReportTile label="Credit Used" value={formatCredit(stats.creditUsed)} />
            </div>
            <div className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="px-4 py-3 border-b border-border text-sm font-medium">Recent Sessions</div>
              {sessions.length === 0 ? (
                <div className="p-6"><EmptyState icon={BarChart3} title="No sessions yet" description="Sessions appear here as soon as entitled users start generating links." /></div>
              ) : (
                <Table>
                  <TableHeader><TableRow><TableHead>User</TableHead><TableHead>Started</TableHead><TableHead>Expires</TableHead><TableHead>Refresh</TableHead><TableHead>Credit</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {sessions.slice(0, 20).map((s) => (
                      <TableRow key={s.id}>
                        <TableCell className="text-sm">{profileFor(s.user_id)?.display_name || profileFor(s.user_id)?.email || s.user_id.slice(0, 8)}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{new Date(s.started_at).toLocaleString()}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{new Date(s.expires_at).toLocaleString()}</TableCell>
                        <TableCell className="text-xs">{s.refresh_count}</TableCell>
                        <TableCell className="text-xs">{formatCredit(s.credit_consumed)}</TableCell>
                        <TableCell><Badge variant="outline" className={SESSION_STATUS_STYLE[s.status]}>{s.status}</Badge></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          </TabsContent>
        </Tabs>

        {/* CREATE BATCH DIALOG */}
        <Dialog open={batchDialog} onOpenChange={setBatchDialog}>
          <DialogContent>
            <DialogHeader><DialogTitle>Add Batch</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div><Label>Batch name</Label><Input value={batchDraft.name} onChange={(e) => setBatchDraft({ ...batchDraft, name: e.target.value })} /></div>
              <div className="grid grid-cols-2 gap-3">
                <div><Label>Start date</Label><Input type="date" value={batchDraft.start_date} onChange={(e) => setBatchDraft({ ...batchDraft, start_date: e.target.value })} /></div>
                <div><Label>End date</Label><Input type="date" value={batchDraft.end_date} onChange={(e) => setBatchDraft({ ...batchDraft, end_date: e.target.value })} /></div>
                <div><Label>Credit allocation</Label><Input type="number" min={0} value={batchDraft.credit_allocation} onChange={(e) => setBatchDraft({ ...batchDraft, credit_allocation: Number(e.target.value) })} /></div>
                <div><Label>Session minutes (override)</Label><Input type="number" min={0} value={batchDraft.session_duration_override ?? ""} onChange={(e) => setBatchDraft({ ...batchDraft, session_duration_override: e.target.value ? Number(e.target.value) : null })} /></div>
              </div>
            </div>
            <DialogFooter><Button variant="ghost" onClick={() => setBatchDialog(false)}>Cancel</Button><Button onClick={saveBatch}>Create</Button></DialogFooter>
          </DialogContent>
        </Dialog>

        {/* CREATE WS DIALOG */}
        <Dialog open={wsDialog} onOpenChange={setWsDialog}>
          <DialogContent>
            <DialogHeader><DialogTitle>Add Workspace Batch</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div><Label>Name</Label><Input value={wsDraft.name} onChange={(e) => setWsDraft({ ...wsDraft, name: e.target.value })} /></div>
              <div className="grid grid-cols-2 gap-3">
                <div><Label>Start date</Label><Input type="date" value={wsDraft.start_date} onChange={(e) => setWsDraft({ ...wsDraft, start_date: e.target.value })} /></div>
                <div><Label>End date</Label><Input type="date" value={wsDraft.end_date} onChange={(e) => setWsDraft({ ...wsDraft, end_date: e.target.value })} /></div>
                <div className="col-span-2"><Label>Shared credit pool</Label><Input type="number" min={0} value={wsDraft.shared_credit_pool} onChange={(e) => setWsDraft({ ...wsDraft, shared_credit_pool: Number(e.target.value) })} /></div>
              </div>
            </div>
            <DialogFooter><Button variant="ghost" onClick={() => setWsDialog(false)}>Cancel</Button><Button onClick={saveWsBatch}>Create</Button></DialogFooter>
          </DialogContent>
        </Dialog>

        {/* ASSIGN DIALOG */}
        <Dialog open={assignDialog} onOpenChange={setAssignDialog}>
          <DialogContent>
            <DialogHeader><DialogTitle>Assign User</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <Label>Select user</Label>
              <Select
                value={assignUserId}
                onValueChange={(v) => {
                  setAssignUserId(v);
                  setAssignAzureObjectId(profiles.find((p) => p.user_id === v)?.azure_object_id ?? "");
                }}
              >
                <SelectTrigger><SelectValue placeholder="Choose a user..." /></SelectTrigger>
                <SelectContent>
                  {profiles
                    .filter((p) => !assignments.some((a) => a.assignee_id === p.user_id && a.assignee_type === "user"))
                    .map((p) => (
                      <SelectItem key={p.user_id} value={p.user_id}>{p.display_name || p.email || p.user_id.slice(0, 8)}</SelectItem>
                    ))}
                </SelectContent>
              </Select>

              {tpl.provider === "azure" && assignUserId && (
                <div className="rounded-lg border border-border bg-muted/20 p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <Label className="text-xs flex items-center gap-1.5"><KeyRound className="h-3.5 w-3.5 text-primary" /> Azure Object ID</Label>
                    {profileFor(assignUserId)?.azure_object_id ? (
                      <Badge variant="outline" className="bg-success/10 text-success border-success/30">Saved</Badge>
                    ) : (
                      <Badge variant="outline" className="bg-warning/10 text-warning border-warning/30">Required</Badge>
                    )}
                  </div>
                  <Input
                    value={assignAzureObjectId}
                    onChange={(e) => setAssignAzureObjectId(e.target.value)}
                    placeholder="00000000-0000-0000-0000-000000000000"
                    className="font-mono text-xs"
                  />
                  <p className="text-[11px] text-muted-foreground">Required for temporary Azure RBAC assignment.</p>
                </div>
              )}

              {tpl.provider === "gcp" && assignUserId && (
                <div className="rounded-lg border border-border bg-muted/10 p-3 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-foreground">GCP identity</span>
                    {profileFor(assignUserId)?.gcp_principal_email ? (
                      <Badge variant="outline" className="bg-success/10 text-success border-success/30 gap-1">
                        <CheckCircle2 className="h-3 w-3" /> Saved
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="bg-warning/10 text-warning border-warning/30">Check identity</Badge>
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {profileFor(assignUserId)?.gcp_principal_email
                      ? profileFor(assignUserId)?.gcp_principal_email
                      : "GCP templates that grant a learner IAM role require the learner's GCP principal email. Set it in User Management → Cloud identity."}
                  </p>
                </div>
              )}

              {tpl.provider === "aws" && (
                <div className="rounded-lg border border-border bg-muted/10 p-3 text-xs text-muted-foreground">
                  AWS access uses the template role binding and does not require a per-user cloud object ID.
                </div>
              )}
            </div>
            <DialogFooter><Button variant="ghost" onClick={() => setAssignDialog(false)}>Cancel</Button><Button onClick={addAssignment} disabled={!assignUserId}>Assign</Button></DialogFooter>
          </DialogContent>
        </Dialog>

        <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete this template?</AlertDialogTitle>
              <AlertDialogDescription>
                This permanently removes the template, its batches, workspace batches, assignments, and session history. This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={deleteTemplate} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">Delete</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </DashboardLayout>
  );
}

function Stat({ icon: Icon, label, value }: { icon: typeof Clock; label: string; value: string }) {
  return (
    <div className="rounded-lg bg-background/40 border border-border/40 px-3 py-2">
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground uppercase tracking-wider">
        <Icon className="h-3 w-3" /> {label}
      </div>
      <div className="text-base font-semibold text-foreground mt-0.5">{value}</div>
    </div>
  );
}

function ReportTile({ label, value, accent }: { label: string; value: string | number; accent?: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`text-2xl font-semibold mt-1 ${accent || "text-foreground"}`}>{value}</div>
    </div>
  );
}
