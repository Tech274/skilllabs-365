import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { supabase } from "@/integrations/supabase/client";
import { resolveReadinessBlock } from "@/lib/readiness-flow";
import {
  buildResolveTimeline,
  downloadCsv,
  filterReadinessRows,
  toReadinessCsv,
  toTimelineCsv,
  type ReadinessAuditRow,
  type TimeRange,
  type TimelineKind,
} from "@/lib/readiness-timeline";
import { motion } from "framer-motion";
import { ShieldAlert, Download, Loader2, RefreshCw, CheckCircle2, Wrench, XCircle, History } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

interface Blocker { field: string; message: string }

type ReadinessRow = ReadinessAuditRow;

const PROVIDERS = ["aws", "azure", "gcp"];

const KIND_META: Record<TimelineKind, { label: string; className: string }> = {
  blocked: { label: "Blocked", className: "text-warning border-warning/40 bg-warning/10" },
  resolved: { label: "Resolved", className: "text-success border-success/40 bg-success/10" },
  resolve_failed: { label: "Re-validation failed", className: "text-destructive border-destructive/40 bg-destructive/10" },
};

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
  const [status, setStatus] = useState<TimelineKind | "all">("all");
  const [range, setRange] = useState<TimeRange>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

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
  const [view, setView] = useState<"blocks" | "lab" | "learner">("blocks");

  /**
   * Marks a readiness block as fixed: re-evaluates the template bindings
   * server-side and, when they now pass, notifies every affected learner so
   * their panel re-checks immediately.
   */
  const resolve = async (templateId: string, label: string) => {
    setResolving(templateId);
    const outcome = await resolveReadinessBlock(templateId);
    setResolving(null);
    if (outcome.error) {
      toast.error("Could not resolve", { description: outcome.error });
      return;
    }
    if (outcome.resolved) {
      toast.success(`${label} is ready`, {
        description: `${outcome.notified} learner(s) notified to retry.`,
      });
    } else {
      toast.warning(`${label} still blocked`, {
        description: (outcome.readiness?.blockers ?? []).map((b: Blocker) => b.field).join(", ")
          || "Bindings are still incomplete.",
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

  // Advanced filters apply to every readiness event (blocks + resolve outcomes)
  // so the timeline and the CSV exports always mirror what is on screen.
  const matching = useMemo(
    () => filterReadinessRows(rows, {
      actor: user,
      labId: lab,
      cloud,
      missingField: field,
      status,
      range,
      from: from || null,
      to: to || null,
    }),
    [rows, user, lab, cloud, field, status, range, from, to],
  );

  const filtered = useMemo(
    () => matching.filter((r) => !r.action || r.action === "template.readiness_blocked"),
    [matching],
  );

  const timeline = useMemo(
    () => buildResolveTimeline(matching, view === "learner" ? "learner" : "lab"),
    [matching, view],
  );

  const exportCsv = () => {
    if (view === "blocks") {
      downloadCsv(toReadinessCsv(matching), `readiness-audit-${Date.now()}.csv`);
      toast.success("CSV exported", { description: `${matching.length} readiness event(s) with missing binding fields.` });
      return;
    }
    const by = view === "learner" ? "learner" : "lab";
    downloadCsv(toTimelineCsv(timeline, by), `resolve-timeline-${by}-${Date.now()}.csv`);
    toast.success("Timeline CSV exported", {
      description: `${timeline.length} ${by} group(s) with fix actions and re-validation outcomes.`,
    });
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
            <Button variant="outline" size="sm" onClick={exportCsv} disabled={matching.length === 0}>
              <Download className="h-4 w-4 mr-1.5" />
              {view === "blocks" ? "Export CSV" : `Export ${view} timeline CSV`}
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
          <Select value={status} onValueChange={(v) => setStatus(v as TimelineKind | "all")}>
            <SelectTrigger><SelectValue placeholder="Status" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Any status</SelectItem>
              <SelectItem value="blocked">Blocked</SelectItem>
              <SelectItem value="resolved">Resolved</SelectItem>
              <SelectItem value="resolve_failed">Re-validation failed</SelectItem>
            </SelectContent>
          </Select>
          <Select value={range} onValueChange={(v) => setRange(v as TimeRange)}>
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

        <Tabs value={view} onValueChange={(v) => setView(v as typeof view)}>
          <TabsList>
            <TabsTrigger value="blocks">Blocks</TabsTrigger>
            <TabsTrigger value="lab">Timeline by lab</TabsTrigger>
            <TabsTrigger value="learner">Timeline by learner</TabsTrigger>
          </TabsList>
        </Tabs>

        {view !== "blocks" ? (
          loading ? (
            <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
          ) : timeline.length === 0 ? (
            <EmptyState
              icon={History}
              title="No resolve activity"
              description="No readiness fixes or re-validations match the current filters."
            />
          ) : (
            <div className="space-y-3">
              {timeline.map((group) => (
                <div key={group.key} className="rounded-lg border border-border bg-card/60 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-medium truncate">
                        {view === "learner" ? group.key : group.labLabel}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {view === "learner"
                          ? group.labLabel
                          : `${group.learners.length} learner(s) affected`}
                        {" · "}{group.blockedCount} block(s) · {group.resolvedCount} resolved · {group.failedCount} failed re-validation
                      </p>
                    </div>
                    <Badge variant="outline" className={KIND_META[group.currentState].className}>
                      {KIND_META[group.currentState].label}
                    </Badge>
                  </div>
                  <ol className="mt-3 space-y-2 border-l border-border pl-4">
                    {group.events.map((e) => (
                      <li key={`${group.key}-${e.id}`} className="relative">
                        <span className="absolute -left-[21px] top-1.5 h-2 w-2 rounded-full bg-primary" />
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline" className={KIND_META[e.kind].className}>
                            {e.kind === "resolved" && <CheckCircle2 className="h-3 w-3 mr-1" />}
                            {e.kind === "resolve_failed" && <XCircle className="h-3 w-3 mr-1" />}
                            {KIND_META[e.kind].label}
                          </Badge>
                          <span className="text-xs text-muted-foreground">{new Date(e.at).toLocaleString()}</span>
                          <span className="text-xs">{e.actor}</span>
                          <Badge variant="outline" className="uppercase text-[10px]">{e.provider}</Badge>
                          {e.kind === "resolved" && (
                            <span className="text-xs text-muted-foreground">{e.learnersNotified} learner(s) re-validated</span>
                          )}
                        </div>
                        {e.missingFields.length > 0 && (
                          <p className="text-xs mt-0.5 font-mono text-warning">{e.missingFields.join(", ")}</p>
                        )}
                        {e.message && <p className="text-xs text-muted-foreground mt-0.5">{e.message}</p>}
                      </li>
                    ))}
                  </ol>
                </div>
              ))}
            </div>
          )
        ) : loading ? (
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
