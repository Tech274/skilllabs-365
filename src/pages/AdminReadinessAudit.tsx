import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import { motion } from "framer-motion";
import { ShieldAlert, Download, Loader2, RefreshCw, CheckCircle2, Wrench } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

interface Blocker { field: string; message: string }

interface ReadinessRow {
  id: string;
  created_at: string;
  action?: string;
  outcome?: string | null;
  actor_email: string | null;
  entity_id: string | null;
  entity_label: string | null;
  message: string | null;
  changes: {
    provider?: string;
    status?: string | null;
    provider_account_linked?: boolean;
    missing_fields?: string[];
    blockers?: Blocker[];
    learner_email?: string | null;
  } | null;
}

const PROVIDERS = ["aws", "azure", "gcp"];

function toCsv(rows: ReadinessRow[]): string {
  const header = ["created_at", "learner", "lab", "cloud", "missing_fields", "message"];
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  return [
    header.join(","),
    ...rows.map((r) => [
      r.created_at,
      r.changes?.learner_email ?? r.actor_email ?? "",
      r.entity_label ?? r.entity_id ?? "",
      r.changes?.provider ?? "",
      (r.changes?.missing_fields ?? []).join(" | "),
      r.message ?? "",
    ].map(esc).join(",")),
  ].join("\n");
}

/**
 * Admin view of every template readiness check that blocked a learner from
 * generating a cloud access link — filterable by learner, lab, cloud and the
 * specific missing binding field.
 */
export default function AdminReadinessAudit() {
  const [rows, setRows] = useState<ReadinessRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState("");
  const [lab, setLab] = useState("all");
  const [cloud, setCloud] = useState("all");
  const [field, setField] = useState("all");

  // Rows contain learner emails and binding details, so they are fetched through
  // the admin-only `readiness-admin` function rather than straight from the table.
  const load = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase.functions.invoke("readiness-admin", { body: { action: "list" } });
    if (error) {
      toast.error("Unable to load readiness audit", { description: "Platform admin access is required." });
      setRows([]);
    } else {
      setRows((data?.rows ?? []) as ReadinessRow[]);
    }
    setLoading(false);
  }, []);

  const [resolving, setResolving] = useState<string | null>(null);

  /**
   * Marks a readiness block as fixed: re-evaluates the template bindings
   * server-side and, when they now pass, notifies every affected learner so
   * their panel re-checks immediately.
   */
  const resolve = async (templateId: string, label: string) => {
    setResolving(templateId);
    const { data, error } = await supabase.functions.invoke("readiness-admin", {
      body: { action: "resolve", template_id: templateId },
    });
    setResolving(null);
    if (error) {
      toast.error("Could not resolve", { description: error.message });
      return;
    }
    if (data?.resolved) {
      toast.success(`${label} is ready`, {
        description: `${data.notified ?? 0} learner(s) notified to retry.`,
      });
    } else {
      toast.warning(`${label} still blocked`, {
        description: (data?.readiness?.blockers ?? []).map((b: Blocker) => b.field).join(", ") || "Bindings are still incomplete.",
      });
    }
    load();
  };

  useEffect(() => { load(); }, [load]);

  const labs = useMemo(() => {
    const map = new Map<string, string>();
    rows.forEach((r) => { if (r.entity_id) map.set(r.entity_id, r.entity_label ?? r.entity_id); });
    return [...map.entries()];
  }, [rows]);

  const fields = useMemo(() => {
    const set = new Set<string>();
    rows.forEach((r) => (r.changes?.missing_fields ?? []).forEach((f) => set.add(f)));
    return [...set].sort();
  }, [rows]);

  const resolvedTemplates = useMemo(() => {
    const set = new Set<string>();
    rows.forEach((r) => { if (r.action === "template.readiness_resolved" && r.entity_id) set.add(r.entity_id); });
    return set;
  }, [rows]);

  const filtered = useMemo(() => rows.filter((r) => {
    if (r.action && r.action !== "template.readiness_blocked") return false;
    const learner = (r.changes?.learner_email ?? r.actor_email ?? "").toLowerCase();
    if (user.trim() && !learner.includes(user.trim().toLowerCase())) return false;
    if (lab !== "all" && r.entity_id !== lab) return false;
    if (cloud !== "all" && r.changes?.provider !== cloud) return false;
    if (field !== "all" && !(r.changes?.missing_fields ?? []).includes(field)) return false;
    return true;
  }), [rows, user, lab, cloud, field]);

  const exportCsv = () => {
    const url = URL.createObjectURL(new Blob([toCsv(filtered)], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `readiness-blocks-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-2xl font-bold flex items-center gap-2">
              <ShieldAlert className="h-6 w-6 text-warning" /> Readiness blocks
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Every time a learner was blocked from generating cloud access because a template binding was incomplete.
            </p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={load} disabled={loading}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              <span className="ml-1.5">Refresh</span>
            </Button>
            <Button variant="outline" size="sm" onClick={exportCsv} disabled={filtered.length === 0}>
              <Download className="h-4 w-4 mr-1.5" /> CSV
            </Button>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Input placeholder="Filter by learner email…" value={user} onChange={(e) => setUser(e.target.value)} />
          <Select value={lab} onValueChange={setLab}>
            <SelectTrigger><SelectValue placeholder="Lab" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All labs</SelectItem>
              {labs.map(([id, label]) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={cloud} onValueChange={setCloud}>
            <SelectTrigger><SelectValue placeholder="Cloud" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All clouds</SelectItem>
              {PROVIDERS.map((p) => <SelectItem key={p} value={p}>{p.toUpperCase()}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={field} onValueChange={setField}>
            <SelectTrigger><SelectValue placeholder="Missing field" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Any missing field</SelectItem>
              {fields.map((f) => <SelectItem key={f} value={f}>{f}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>

        {loading ? (
          <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={ShieldAlert}
            title="No readiness blocks"
            description="No learner has been blocked by an incomplete cloud binding for the current filters."
          />
        ) : (
          <div className="space-y-2">
            {filtered.map((r, i) => (
              <motion.div
                key={r.id}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: Math.min(i * 0.02, 0.3) }}
                className="rounded-lg border border-border bg-card/60 p-4"
              >
                <div className="flex flex-wrap items-center gap-2 justify-between">
                  <div className="flex items-center gap-2 min-w-0">
                    <Badge variant="outline" className="uppercase">{r.changes?.provider ?? "—"}</Badge>
                    <span className="font-medium truncate">{r.entity_label ?? r.entity_id}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    {resolvedTemplates.has(r.entity_id ?? "") && (
                      <Badge variant="outline" className="text-success border-success/40 bg-success/10">
                        <CheckCircle2 className="h-3 w-3 mr-1" /> Resolved
                      </Badge>
                    )}
                    <span className="text-xs text-muted-foreground">{new Date(r.created_at).toLocaleString()}</span>
                    {r.entity_id && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={resolving === r.entity_id}
                        onClick={() => resolve(r.entity_id!, r.entity_label ?? "Template")}
                      >
                        {resolving === r.entity_id
                          ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                          : <Wrench className="h-3.5 w-3.5 mr-1.5" />}
                        Mark fixed & re-validate
                      </Button>
                    )}
                  </div>
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  Learner: <span className="text-foreground">{r.changes?.learner_email ?? r.actor_email ?? "unknown"}</span>
                  {r.changes?.provider_account_linked === false && " · no resource provider linked"}
                </p>
                <ul className="mt-2 space-y-1">
                  {(r.changes?.blockers ?? (r.changes?.missing_fields ?? []).map((f) => ({ field: f, message: "" }))).map((b) => (
                    <li key={b.field} className="text-xs">
                      <span className="font-mono text-warning">{b.field}</span>
                      {b.message && <span className="text-muted-foreground"> — {b.message}</span>}
                    </li>
                  ))}
                </ul>
              </motion.div>
            ))}
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
