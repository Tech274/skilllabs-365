import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import { downloadCsv } from "@/lib/readiness-timeline";
import {
  bucketSeries,
  cacheHitRatio,
  toMetricsCsv,
  topTemplates,
  READINESS_METRIC_LABELS,
  READINESS_METRIC_ORDER,
  type ReadinessAlert,
  type ReadinessMetricRow,
  type ReadinessSummary,
} from "@/lib/readiness-metrics";
import { motion } from "framer-motion";
import { Activity, AlertTriangle, Download, Gauge, Loader2, RefreshCw, ShieldAlert, Timer } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Area, AreaChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import { toast } from "sonner";

const WINDOWS = [
  { value: "6", label: "Last 6 hours", bucket: 15 },
  { value: "24", label: "Last 24 hours", bucket: 60 },
  { value: "72", label: "Last 3 days", bucket: 180 },
  { value: "168", label: "Last 7 days", bucket: 360 },
];

const SERIES_COLORS: Record<string, string> = {
  cache_hit: "hsl(var(--success))",
  cache_miss: "hsl(var(--primary))",
  cache_stale: "hsl(var(--muted-foreground))",
  rate_limited: "hsl(var(--destructive))",
  publish_blocked: "hsl(var(--warning))",
  forbidden: "hsl(var(--muted-foreground))",
};

/**
 * Polling-cost dashboard for the learner readiness endpoint: cache hit/miss
 * ratio, 429 + Retry-After pressure and blocked publish attempts, plus the
 * alerts the backend raised for the last hour.
 */
export default function AdminReadinessMetrics() {
  const [rows, setRows] = useState<ReadinessMetricRow[]>([]);
  const [summary, setSummary] = useState<ReadinessSummary | null>(null);
  const [alerts, setAlerts] = useState<ReadinessAlert[]>([]);
  const [loading, setLoading] = useState(true);
  const [hours, setHours] = useState("24");
  const [provider, setProvider] = useState("all");

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase.functions.invoke("readiness-admin", {
      body: {
        action: "readiness_metrics",
        hours: Number(hours),
        ...(provider !== "all" ? { provider } : {}),
      },
    });
    if (error) {
      toast.error("Unable to load readiness metrics", { description: "Platform admin access is required." });
      setRows([]); setSummary(null); setAlerts([]);
    } else {
      setRows((data?.rows ?? []) as ReadinessMetricRow[]);
      setSummary((data?.summary ?? null) as ReadinessSummary | null);
      setAlerts((data?.alerts ?? []) as ReadinessAlert[]);
    }
    setLoading(false);
  }, [hours, provider]);

  useEffect(() => { load(); }, [load]);

  // Auto-refresh so a spike shows up without the operator reloading.
  useEffect(() => {
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [load]);

  const bucketMinutes = WINDOWS.find(w => w.value === hours)?.bucket ?? 60;
  const series = useMemo(() => bucketSeries(rows, bucketMinutes), [rows, bucketMinutes]);
  const totals = summary?.totals ?? {};
  const ratio = cacheHitRatio(totals);
  const busiest = useMemo(() => topTemplates(rows), [rows]);

  const kpis = [
    {
      label: "Cache hit ratio",
      value: `${(ratio * 100).toFixed(0)}%`,
      hint: `${totals.cache_hit ?? 0} hits / ${totals.cache_miss ?? 0} misses`,
      icon: Gauge,
      tone: ratio >= 0.35 ? "text-success" : "text-warning",
    },
    {
      label: "Readiness calls",
      value: String(summary?.calls ?? 0),
      hint: `over the last ${hours}h`,
      icon: Activity,
      tone: "text-primary",
    },
    {
      label: "429 / Retry-After",
      value: String(totals.rate_limited ?? 0),
      hint: `${((summary?.rateLimitedRatio ?? 0) * 100).toFixed(1)}% of calls throttled`,
      icon: Timer,
      tone: (totals.rate_limited ?? 0) > 0 ? "text-destructive" : "text-muted-foreground",
    },
    {
      label: "Publish blocked",
      value: String(totals.publish_blocked ?? 0),
      hint: "incomplete provider bindings",
      icon: ShieldAlert,
      tone: (totals.publish_blocked ?? 0) > 0 ? "text-warning" : "text-muted-foreground",
    },
  ];

  const exportCsv = () => {
    downloadCsv(toMetricsCsv(rows), `readiness-metrics-${hours}h-${Date.now()}.csv`);
    toast.success("CSV exported", { description: `${rows.length} metric bucket(s).` });
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-2xl font-bold flex items-center gap-2">
              <Gauge className="h-6 w-6 text-primary" aria-hidden="true" />
              Readiness Polling Monitor
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Cache efficiency, throttling and blocked publishes for the learner readiness endpoint.
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <Select value={provider} onValueChange={setProvider}>
              <SelectTrigger className="w-[150px]" aria-label="Filter by provider">
                <SelectValue placeholder="Provider" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All providers</SelectItem>
                <SelectItem value="aws">AWS</SelectItem>
                <SelectItem value="azure">Azure</SelectItem>
                <SelectItem value="gcp">GCP</SelectItem>
              </SelectContent>
            </Select>
            <Select value={hours} onValueChange={setHours}>
              <SelectTrigger className="w-[160px]" aria-label="Select time window">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {WINDOWS.map(w => <SelectItem key={w.value} value={w.value}>{w.label}</SelectItem>)}
              </SelectContent>
            </Select>
            <Button variant="outline" size="sm" onClick={load} disabled={loading}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              <span className="ml-2">Refresh</span>
            </Button>
            <Button variant="outline" size="sm" onClick={exportCsv} disabled={rows.length === 0}>
              <Download className="h-4 w-4" /><span className="ml-2">CSV</span>
            </Button>
          </div>
        </div>

        {alerts.length > 0 && (
          <div className="space-y-2" role="status" aria-live="polite">
            {alerts.map(alert => (
              <motion.div
                key={alert.metric}
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                className={`rounded-xl border p-4 flex items-start gap-3 ${
                  alert.severity === "critical"
                    ? "border-destructive/40 bg-destructive/10"
                    : "border-warning/40 bg-warning/10"
                }`}
              >
                <AlertTriangle className={`h-5 w-5 mt-0.5 shrink-0 ${alert.severity === "critical" ? "text-destructive" : "text-warning"}`} aria-hidden="true" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-medium text-sm">{alert.message}</p>
                    <Badge variant="outline" className="text-[10px] uppercase">{alert.severity}</Badge>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    {alert.metric} = {alert.value} (threshold {alert.threshold}) · logged to the capacity &amp; cost alert feed
                  </p>
                </div>
              </motion.div>
            ))}
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {kpis.map(kpi => (
            <div key={kpi.label} className="rounded-xl border border-border bg-card p-4">
              <div className="flex items-center justify-between">
                <span className="text-xs uppercase tracking-wide text-muted-foreground">{kpi.label}</span>
                <kpi.icon className={`h-4 w-4 ${kpi.tone}`} aria-hidden="true" />
              </div>
              <p className={`text-2xl font-bold mt-2 ${kpi.tone}`}>{kpi.value}</p>
              <p className="text-xs text-muted-foreground mt-1">{kpi.hint}</p>
            </div>
          ))}
        </div>

        {loading && rows.length === 0 ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="h-6 w-6 animate-spin text-primary" />
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={Activity}
            title="No readiness traffic recorded"
            description="Counters appear once learners open a cloud access template in this window."
          />
        ) : (
          <>
            <div className="rounded-xl border border-border bg-card p-4">
              <h2 className="text-sm font-semibold mb-4">Cache hits vs misses</h2>
              <div className="h-64">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={series}>
                    <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                    <XAxis dataKey="label" tick={{ fontSize: 11 }} stroke="hsl(var(--muted-foreground))" />
                    <YAxis tick={{ fontSize: 11 }} stroke="hsl(var(--muted-foreground))" allowDecimals={false} />
                    <Tooltip contentStyle={{ background: "hsl(var(--card))", border: "1px solid hsl(var(--border))", borderRadius: 8, fontSize: 12 }} />
                    <Legend wrapperStyle={{ fontSize: 12 }} />
                    {(["cache_hit", "cache_stale", "cache_miss"] as const).map(k => (
                      <Area
                        key={k} type="monotone" dataKey={k} stackId="1"
                        name={READINESS_METRIC_LABELS[k]}
                        stroke={SERIES_COLORS[k]} fill={SERIES_COLORS[k]} fillOpacity={0.2}
                      />
                    ))}
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="rounded-xl border border-border bg-card p-4">
              <h2 className="text-sm font-semibold mb-4">Throttling &amp; blocked publishes</h2>
              <div className="h-56">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={series}>
                    <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                    <XAxis dataKey="label" tick={{ fontSize: 11 }} stroke="hsl(var(--muted-foreground))" />
                    <YAxis tick={{ fontSize: 11 }} stroke="hsl(var(--muted-foreground))" allowDecimals={false} />
                    <Tooltip contentStyle={{ background: "hsl(var(--card))", border: "1px solid hsl(var(--border))", borderRadius: 8, fontSize: 12 }} />
                    <Legend wrapperStyle={{ fontSize: 12 }} />
                    {(["rate_limited", "publish_blocked", "forbidden"] as const).map(k => (
                      <Line key={k} type="monotone" dataKey={k} name={READINESS_METRIC_LABELS[k]} stroke={SERIES_COLORS[k]} dot={false} strokeWidth={2} />
                    ))}
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="grid gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-border bg-card p-4">
                <h2 className="text-sm font-semibold mb-3">Busiest templates</h2>
                {busiest.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No per-template attribution in this window.</p>
                ) : (
                  <ul className="space-y-2">
                    {busiest.map(t => (
                      <li key={t.template_id} className="flex items-center justify-between gap-3 text-sm">
                        <span className="font-mono text-xs truncate">{t.template_id}</span>
                        <span className="flex items-center gap-2 shrink-0">
                          {t.provider && <Badge variant="outline" className="uppercase text-[10px]">{t.provider}</Badge>}
                          <span className="text-muted-foreground">{t.total} calls</span>
                          {t.rate_limited > 0 && (
                            <Badge variant="outline" className="text-[10px] text-destructive border-destructive/40">
                              {t.rate_limited} × 429
                            </Badge>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="rounded-xl border border-border bg-card p-4">
                <h2 className="text-sm font-semibold mb-3">Totals ({hours}h)</h2>
                <ul className="space-y-2">
                  {READINESS_METRIC_ORDER.map(metric => (
                    <li key={metric} className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">{READINESS_METRIC_LABELS[metric]}</span>
                      <span className="font-medium tabular-nums">{totals[metric] ?? 0}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
