import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/integrations/supabase/client";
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
import { Activity, AlertTriangle, Clock, Loader2, RefreshCw, Timer } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

const STATE_STYLES: Record<QueueEntry["state"], string> = {
  failing: "text-destructive border-destructive/40 bg-destructive/10",
  due: "text-warning border-warning/40 bg-warning/10",
  pending: "text-muted-foreground border-border bg-muted/30",
  healthy: "text-success border-success/40 bg-success/10",
};

/**
 * Admin observability for the lab watchdog: which labs/providers are queued for
 * reconcile, how many retry attempts each has burnt and when the next backoff
 * attempt is due.
 */
export default function AdminWatchdogQueue() {
  const [failures, setFailures] = useState<WatchdogFailureRow[]>([]);
  const [vms, setVms] = useState<QueuedVm[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const [failureRes, vmRes] = await Promise.all([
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
    ]);

    if (failureRes.error || vmRes.error) {
      toast.error("Unable to load watchdog queue", {
        description: failureRes.error?.message ?? vmRes.error?.message,
      });
    }
    setFailures((failureRes.data ?? []) as unknown as WatchdogFailureRow[]);
    setVms(((vmRes.data ?? []) as unknown as (QueuedVm & { lab_templates?: { name?: string } | null })[])
      .map((v) => ({ ...v, lab_name: v.lab_templates?.name ?? null })));
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const queue = useMemo(() => buildWatchdogQueue(failures, vms), [failures, vms]);
  const schedule = useMemo(() => backoffSchedule(), []);
  const failing = queue.filter((q) => q.state === "failing").length;
  const due = queue.filter((q) => q.state === "due").length;

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-2xl font-bold flex items-center gap-2">
              <Activity className="h-6 w-6 text-primary" /> Watchdog retry queue
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Retry attempts, backoff schedule and the current reconcile queue per lab and provider.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={load} disabled={loading}>
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            <span className="ml-1.5">Refresh</span>
          </Button>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Card><CardContent className="pt-6">
            <p className="text-xs text-muted-foreground">Failing</p>
            <p className="text-2xl font-bold text-destructive">{failing}</p>
          </CardContent></Card>
          <Card><CardContent className="pt-6">
            <p className="text-xs text-muted-foreground">Due for reconcile</p>
            <p className="text-2xl font-bold text-warning">{due}</p>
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
            {queue.map((entry, i) => (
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
                    <Badge variant="outline" className={STATE_STYLES[entry.state]}>
                      {entry.state === "failing" && <AlertTriangle className="h-3 w-3 mr-1" />}
                      {entry.state === "due" && <Clock className="h-3 w-3 mr-1" />}
                      {entry.state}
                    </Badge>
                    <span className="text-xs text-muted-foreground font-mono">
                      attempts {entry.attempts}/{RETRY_ATTEMPTS}
                      {entry.exhausted ? " · exhausted" : ` · next ≤ ${formatDelay(entry.nextRetryInMs)}`}
                    </span>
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
              </motion.div>
            ))}
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
