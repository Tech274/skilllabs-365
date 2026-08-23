import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { supabase } from "@/integrations/supabase/client";
import { downloadCsv } from "@/lib/readiness-timeline";
import {
  breachesSla,
  DEFAULT_SLA_MINUTES,
  overdueMinutes,
  summarizeTrail,
  toTrailCsv,
  type ReconcileTrailRow,
} from "@/lib/reconcile-trail";
import {
  backoffSchedule,
  buildWatchdogQueue,
  formatDelay,
  RETRY_ATTEMPTS,
  type QueueEntry,
  type QueuedVm,
  type WatchdogFailureRow,
} from "@/lib/watchdog-queue";
import { motion } from "framer-motion";
import {
  Activity, AlertTriangle, Clock, Download, FlaskConical, Loader2, RefreshCw, Timer,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

const STATE_STYLES: Record<QueueEntry["state"], string> = {
  failing: "text-destructive border-destructive/40 bg-destructive/10",
  due: "text-warning border-warning/40 bg-warning/10",
  pending: "text-muted-foreground border-border bg-muted/30",
  healthy: "text-success border-success/40 bg-success/10",
};

const OUTCOME_STYLES: Record<string, string> = {
  succeeded: "text-success border-success/40 bg-success/10",
  failed: "text-destructive border-destructive/40 bg-destructive/10",
  retrying: "text-warning border-warning/40 bg-warning/10",
  deferred: "text-warning border-warning/40 bg-warning/10",
  skipped: "text-muted-foreground border-border bg-muted/30",
  started: "text-muted-foreground border-border bg-muted/30",
};

interface ReplayStep {
  step: string;
  recorded_outcome: string | null;
  recorded_state: string | null;
  recorded_error: string | null;
  observed_outcome: string;
  observed_state: string | null;
  observed_error: string | null;
  matches: boolean;
  note: string;
}

interface ReplayResult {
  verdict: string;
  drift: number;
  recorded_events: number;
  steps: ReplayStep[];
}

/**
 * Admin observability for the lab watchdog: which labs/providers are queued for
 * reconcile, how many retry attempts each has burnt, the immutable reconcile
 * audit trail behind them and a sandboxed incident replay.
 */
export default function AdminWatchdogQueue() {
  const [failures, setFailures] = useState<WatchdogFailureRow[]>([]);
  const [vms, setVms] = useState<QueuedVm[]>([]);
  const [trail, setTrail] = useState<ReconcileTrailRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [replayFor, setReplayFor] = useState<QueueEntry | null>(null);
  const [replaying, setReplaying] = useState(false);
  const [replay, setReplay] = useState<ReplayResult | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const [failureRes, vmRes, trailRes] = await Promise.all([
      supabase
        .from("admin_audit_logs")
        .select("id, created_at, entity_id, entity_label, message, changes")
        .eq("action", "watchdog.failure")
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .limit(300),
      supabase
        .from("virtual_machines")
        .select("id, provider, status, region, expires_at, lab_templates(name)")
        .in("status", ["provisioning", "starting", "running", "idle", "expired", "stopped", "deallocated"])
        .order("expires_at", { ascending: true })
        .limit(200),
      supabase
        .from("reconcile_audit_trail")
        .select("*")
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .limit(400),
    ]);

    if (failureRes.error || vmRes.error) {
      toast.error("Unable to load watchdog queue", {
        description: failureRes.error?.message ?? vmRes.error?.message,
      });
    }
    setFailures((failureRes.data ?? []) as unknown as WatchdogFailureRow[]);
    setVms(((vmRes.data ?? []) as unknown as (QueuedVm & { lab_templates?: { name?: string } | null })[])
      .map((v) => ({ ...v, lab_name: v.lab_templates?.name ?? null })));
    setTrail((trailRes.data ?? []) as unknown as ReconcileTrailRow[]);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const queue = useMemo(() => buildWatchdogQueue(failures, vms), [failures, vms]);
  const schedule = useMemo(() => backoffSchedule(), []);
  const trailByVm = useMemo(() => {
    const map = new Map<string, ReconcileTrailRow[]>();
    summarizeTrail(trail).forEach((s) => { if (s.vmId) map.set(s.vmId, s.rows); });
    return map;
  }, [trail]);

  const failing = queue.filter((q) => q.state === "failing").length;
  const due = queue.filter((q) => q.state === "due").length;
  const breached = queue.filter((q) => breachesSla(q.expiresAt)).length;

  const exportTrail = () => {
    downloadCsv(toTrailCsv(trail), `reconcile-trail-${Date.now()}.csv`);
    toast.success("Reconcile trail exported", { description: `${trail.length} transition(s).` });
  };

  const runReplay = async (entry: QueueEntry) => {
    setReplayFor(entry);
    setReplay(null);
    setReplaying(true);
    const { data, error } = await supabase.functions.invoke("reconcile-replay", {
      body: { vm_id: entry.vmId },
    });
    setReplaying(false);
    if (error) {
      toast.error("Replay failed", { description: error.message });
      return;
    }
    setReplay(data as ReplayResult);
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-2xl font-bold flex items-center gap-2">
              <Activity className="h-6 w-6 text-primary" /> Watchdog retry queue
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Retry attempts, backoff schedule, SLA breaches and the immutable reconcile trail per lab and provider.
            </p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={load} disabled={loading}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              <span className="ml-1.5">Refresh</span>
            </Button>
            <Button variant="outline" size="sm" onClick={exportTrail} disabled={trail.length === 0}>
              <Download className="h-4 w-4 mr-1.5" /> Export trail
            </Button>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-4">
          <Card><CardContent className="pt-6">
            <p className="text-xs text-muted-foreground">Failing</p>
            <p className="text-2xl font-bold text-destructive">{failing}</p>
          </CardContent></Card>
          <Card><CardContent className="pt-6">
            <p className="text-xs text-muted-foreground">Due for reconcile</p>
            <p className="text-2xl font-bold text-warning">{due}</p>
          </CardContent></Card>
          <Card><CardContent className="pt-6">
            <p className="text-xs text-muted-foreground">SLA breached ({DEFAULT_SLA_MINUTES}m)</p>
            <p className="text-2xl font-bold text-destructive">{breached}</p>
          </CardContent></Card>
          <Card><CardContent className="pt-6">
            <p className="text-xs text-muted-foreground">Tracked labs (24h)</p>
            <p className="text-2xl font-bold">{queue.length}</p>
          </CardContent></Card>
        </div>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <Timer className="h-4 w-4 text-muted-foreground" /> Backoff schedule ({RETRY_ATTEMPTS} attempts)
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {schedule.map((s) => (
              <Badge key={s.attempt} variant="outline" className="font-mono">
                after attempt {s.attempt}: wait ≤ {formatDelay(s.delayMs)} (total {formatDelay(s.cumulativeMs)})
              </Badge>
            ))}
            <span className="text-xs text-muted-foreground self-center">
              Full jitter applies, so real waits fall between half and the shown maximum.
            </span>
          </CardContent>
        </Card>

        {loading ? (
          <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
        ) : queue.length === 0 ? (
          <EmptyState
            icon={Activity}
            title="Reconcile queue is empty"
            description="No lab is awaiting reconcile and the watchdog has not failed in the last 24 hours."
          />
        ) : (
          <div className="space-y-2">
            {queue.map((entry, i) => {
              const rows = entry.vmId ? trailByVm.get(entry.vmId) ?? [] : [];
              const overdue = overdueMinutes(entry.expiresAt);
              const sla = breachesSla(entry.expiresAt);
              return (
                <motion.div
                  key={entry.key}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: Math.min(i * 0.02, 0.3) }}
                  className="rounded-lg border border-border bg-card/60 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Badge variant="outline" className="uppercase">{entry.provider}</Badge>
                      <span className="font-medium truncate">{entry.labLabel}</span>
                      {entry.region && <span className="text-xs text-muted-foreground">{entry.region}</span>}
                    </div>
                    <div className="flex items-center gap-2">
                      {sla && (
                        <Badge variant="outline" className="text-destructive border-destructive/40 bg-destructive/10">
                          <AlertTriangle className="h-3 w-3 mr-1" /> SLA breach · {overdue}m overdue
                        </Badge>
                      )}
                      <Badge variant="outline" className={STATE_STYLES[entry.state]}>
                        {entry.state === "failing" && <AlertTriangle className="h-3 w-3 mr-1" />}
                        {entry.state === "due" && <Clock className="h-3 w-3 mr-1" />}
                        {entry.state}
                      </Badge>
                      <span className="text-xs text-muted-foreground font-mono">
                        attempts {entry.attempts}/{RETRY_ATTEMPTS}
                        {entry.exhausted ? " · exhausted" : ` · next ≤ ${formatDelay(entry.nextRetryInMs)}`}
                      </span>
                      {entry.vmId && (
                        <Button size="sm" variant="outline" onClick={() => runReplay(entry)}>
                          <FlaskConical className="h-3.5 w-3.5 mr-1.5" /> Replay
                        </Button>
                      )}
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    {entry.status && <>status <span className="text-foreground">{entry.status}</span> · </>}
                    expires {entry.expiresAt ? new Date(entry.expiresAt).toLocaleString() : "—"}
                    {entry.steps.length > 0 && <> · steps <span className="font-mono">{entry.steps.join(", ")}</span></>}
                  </p>
                  {entry.lastError && (
                    <p className="text-xs mt-2 text-destructive/90">
                      {new Date(entry.lastFailureAt ?? "").toLocaleString()} — {entry.lastError}
                    </p>
                  )}

                  {rows.length > 0 && (
                    <div className="mt-3 border-t border-border pt-2">
                      <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">
                        Reconcile trail (append-only)
                      </p>
                      <ul className="space-y-1">
                        {rows.slice(0, 6).map((r) => (
                          <li key={r.id} className="text-xs flex flex-wrap items-center gap-2">
                            <span className="text-muted-foreground font-mono">
                              {new Date(r.created_at).toLocaleTimeString()}
                            </span>
                            <Badge variant="outline" className={OUTCOME_STYLES[r.outcome] ?? ""}>{r.outcome}</Badge>
                            <span className="font-mono">{r.step}</span>
                            <span className="text-muted-foreground">
                              attempt {r.attempt}/{r.max_attempts}
                              {r.backoff_delay_ms != null && ` · backoff ≤ ${formatDelay(r.backoff_delay_ms)}`}
                            </span>
                            {(r.from_state || r.to_state) && (
                              <span className="font-mono text-muted-foreground">
                                {r.from_state ?? "?"} → {r.to_state ?? "?"}
                              </span>
                            )}
                            {r.error_cause && (
                              <Badge variant="outline" className="text-[10px] uppercase">{r.error_cause}</Badge>
                            )}
                            {r.error_message && (
                              <span className="text-destructive/90 truncate max-w-[28rem]">{r.error_message}</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </motion.div>
              );
            })}
          </div>
        )}
      </div>

      <Dialog open={Boolean(replayFor)} onOpenChange={(o) => { if (!o) { setReplayFor(null); setReplay(null); } }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FlaskConical className="h-4 w-4 text-primary" /> Incident replay — {replayFor?.labLabel}
            </DialogTitle>
            <DialogDescription>
              Re-runs the last reconcile/resolve sequence in a read-only sandbox (describe calls only, nothing is
              created, deleted or notified) and compares the result to the recorded trail.
            </DialogDescription>
          </DialogHeader>
          {replaying ? (
            <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
          ) : replay ? (
            <div className="space-y-3">
              <Badge
                variant="outline"
                className={replay.drift === 0
                  ? "text-success border-success/40 bg-success/10"
                  : "text-warning border-warning/40 bg-warning/10"}
              >
                {replay.verdict} · {replay.recorded_events} recorded event(s)
              </Badge>
              {replay.steps.map((s) => (
                <div key={s.step} className="rounded-md border border-border p-3 text-xs space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-medium">{s.step}</span>
                    <Badge variant="outline" className={s.matches
                      ? "text-success border-success/40 bg-success/10"
                      : "text-warning border-warning/40 bg-warning/10"}>
                      {s.matches ? "matches recorded" : "differs"}
                    </Badge>
                  </div>
                  <p className="text-muted-foreground">
                    recorded: {s.recorded_outcome ?? "—"} {s.recorded_state ? `(${s.recorded_state})` : ""}
                    {s.recorded_error ? ` — ${s.recorded_error}` : ""}
                  </p>
                  <p>
                    observed: {s.observed_outcome} {s.observed_state ? `(${s.observed_state})` : ""}
                    {s.observed_error ? ` — ${s.observed_error}` : ""}
                  </p>
                  <p className="text-muted-foreground">{s.note}</p>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground py-6">No replay result.</p>
          )}
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}
