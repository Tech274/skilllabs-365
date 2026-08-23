import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import { downloadCsv } from "@/lib/readiness-timeline";
import {
  bindingFields,
  buildBindingTimeline,
  filterBindingTimeline,
  toBindingTimelineCsv,
  type BindingAuditRow,
  type BindingEventKind,
} from "@/lib/readiness-binding-timeline";
import { motion } from "framer-motion";
import { CheckCircle2, Download, History, Loader2, RefreshCw, Wrench, XCircle, AlertTriangle } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

const PROVIDERS = ["aws", "azure", "gcp"];

const KIND_META: Record<BindingEventKind, { label: string; className: string; icon: typeof Wrench }> = {
  binding_updated: { label: "Binding updated", className: "text-primary border-primary/40 bg-primary/10", icon: Wrench },
  blocked: { label: "Learner blocked", className: "text-warning border-warning/40 bg-warning/10", icon: AlertTriangle },
  resolved: { label: "Resolved", className: "text-success border-success/40 bg-success/10", icon: CheckCircle2 },
  resolve_failed: { label: "Re-validation failed", className: "text-destructive border-destructive/40 bg-destructive/10", icon: XCircle },
};

/**
 * Admin readiness timeline: how the cloud blockers (GCP access method, project
 * id, Azure object id, AWS role …) changed over time for each template binding.
 */
export default function AdminReadinessTimeline() {
  const [rows, setRows] = useState<BindingAuditRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [template, setTemplate] = useState("");
  const [provider, setProvider] = useState("all");
  const [field, setField] = useState("all");
  const [state, setState] = useState<"all" | "ready" | "blocked">("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase.functions.invoke("readiness-admin", {
      body: { action: "binding_timeline", limit: 1000 },
    });
    if (error) {
      toast.error("Unable to load readiness timeline", { description: "Platform admin access is required." });
      setRows([]);
    } else {
      setRows((data?.rows ?? []) as BindingAuditRow[]);
    }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const groups = useMemo(() => buildBindingTimeline(rows), [rows]);
  const fields = useMemo(() => bindingFields(groups), [groups]);
  const filtered = useMemo(
    () => filterBindingTimeline(groups, { template, provider, field, state, from, to }),
    [groups, template, provider, field, state, from, to],
  );

  const exportCsv = () => {
    downloadCsv(toBindingTimelineCsv(filtered), `readiness-binding-timeline-${Date.now()}.csv`);
    toast.success("CSV exported", {
      description: `${filtered.reduce((n, g) => n + g.events.length, 0)} binding event(s) across ${filtered.length} template(s).`,
    });
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-2xl font-bold flex items-center gap-2">
              <History className="h-6 w-6 text-primary" /> Readiness timeline
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              How the cloud binding blockers changed over time for every access template — who edited what, and which
              blockers it cleared or introduced.
            </p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={load} disabled={loading}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              <span className="ml-1.5">Refresh</span>
            </Button>
            <Button variant="outline" size="sm" onClick={exportCsv} disabled={filtered.length === 0}>
              <Download className="h-4 w-4 mr-1.5" /> Export CSV
            </Button>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Input placeholder="Filter by template…" value={template} onChange={(e) => setTemplate(e.target.value)} aria-label="Template" />
          <Select value={provider} onValueChange={setProvider}>
            <SelectTrigger aria-label="Cloud"><SelectValue placeholder="Cloud" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All clouds</SelectItem>
              {PROVIDERS.map((p) => <SelectItem key={p} value={p}>{p.toUpperCase()}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={field} onValueChange={setField}>
            <SelectTrigger aria-label="Binding field"><SelectValue placeholder="Binding field" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Any binding field</SelectItem>
              {fields.map((f) => <SelectItem key={f} value={f}>{f}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={state} onValueChange={(v) => setState(v as typeof state)}>
            <SelectTrigger aria-label="Current state"><SelectValue placeholder="Current state" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Any state</SelectItem>
              <SelectItem value="ready">Currently ready</SelectItem>
              <SelectItem value="blocked">Currently blocked</SelectItem>
            </SelectContent>
          </Select>
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From date" />
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To date" />
        </div>

        {loading ? (
          <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={History}
            title="No binding changes"
            description="No template binding edits or readiness events match the current filters."
          />
        ) : (
          <div className="space-y-3">
            {filtered.map((group, i) => (
              <motion.div
                key={group.templateId}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: Math.min(i * 0.03, 0.3) }}
                className="rounded-lg border border-border bg-card/60 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium truncate">{group.templateLabel}</p>
                    <p className="text-xs text-muted-foreground font-mono">
                      {group.provider.toUpperCase()} · {group.events.length} event(s) · last{" "}
                      {new Date(group.lastActivityAt).toLocaleString()}
                    </p>
                  </div>
                  <Badge
                    variant="outline"
                    className={group.ready
                      ? "text-success border-success/40 bg-success/10"
                      : "text-warning border-warning/40 bg-warning/10"}
                  >
                    {group.ready ? "Ready" : `Blocked: ${group.currentBlockers.join(", ") || "unknown"}`}
                  </Badge>
                </div>

                <ol className="mt-4 space-y-3 border-l border-border pl-4">
                  {group.events.map((e) => {
                    const meta = KIND_META[e.kind];
                    const Icon = meta.icon;
                    return (
                      <li key={e.id} className="relative">
                        <span className="absolute -left-[21px] top-1 h-3 w-3 rounded-full bg-background border border-border" />
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline" className={meta.className}>
                            <Icon className="h-3 w-3 mr-1" /> {meta.label}
                          </Badge>
                          <span className="text-xs text-muted-foreground">{new Date(e.at).toLocaleString()}</span>
                          <span className="text-xs text-muted-foreground truncate">· {e.actor}</span>
                        </div>
                        {e.fields.length > 0 && (
                          <p className="mt-1 text-xs text-muted-foreground">
                            Edited: <span className="font-mono">{e.fields.join(", ")}</span>
                          </p>
                        )}
                        <div className="mt-1 flex flex-wrap gap-1.5">
                          {e.cleared.map((f) => (
                            <Badge key={`c-${f}`} variant="outline" className="text-success border-success/40 bg-success/10 font-mono text-[10px]">
                              cleared {f}
                            </Badge>
                          ))}
                          {e.introduced.map((f) => (
                            <Badge key={`i-${f}`} variant="outline" className="text-destructive border-destructive/40 bg-destructive/10 font-mono text-[10px]">
                              + {f}
                            </Badge>
                          ))}
                          {e.blockers.length === 0 && (
                            <Badge variant="outline" className="text-success border-success/40 bg-success/10 text-[10px]">
                              no blockers
                            </Badge>
                          )}
                        </div>
                        {e.message && <p className="mt-1 text-xs text-muted-foreground">{e.message}</p>}
                      </li>
                    );
                  })}
                </ol>
              </motion.div>
            ))}
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
