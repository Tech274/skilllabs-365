import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent,
  DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { supabase } from "@/integrations/supabase/client";
import { motion } from "framer-motion";
import { ClipboardList, Columns3, Download, Loader2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { DATE_PRESETS, resolveDateRange, type DatePreset } from "@/pages/AdminAccessAudit";
import {
  AUDIT_SOURCE_LABEL, DEFAULT_PLATFORM_AUDIT_COLUMNS, PLATFORM_AUDIT_COLUMNS, actorOf,
  filterPlatformAuditRows, mergeAuditTimelines, providerOf, provisioningEventToAuditRow,
  reconcileTrailToAuditRow, sourceOf, toPlatformAuditCsv,
  type AuditSource, type PlatformAuditRow,
} from "@/lib/platform-audit";

const PROVIDERS = ["aws", "azure", "gcp"];

function outcomeBadge(outcome: string) {
  const tone = outcome === "success"
    ? "bg-success/10 text-success border-success/30"
    : outcome === "blocked"
      ? "bg-warning/10 text-warning border-warning/30"
      : "bg-destructive/10 text-destructive border-destructive/30";
  return <Badge variant="outline" className={tone}>{outcome}</Badge>;
}

/**
 * One place to trace every governed platform action: access requests, template
 * policy changes, cloud identity updates, readiness blocks, grants/revokes and
 * budget blocks all land in `admin_audit_logs`.
 */
export default function AdminPlatformAudit() {
  const [rows, setRows] = useState<PlatformAuditRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [action, setAction] = useState("all");
  const [actor, setActor] = useState("all");
  const [entityType, setEntityType] = useState("all");
  const [provider, setProvider] = useState("all");
  const [outcome, setOutcome] = useState("all");
  const [source, setSource] = useState("all");
  const [preset, setPreset] = useState<DatePreset>("7d");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [columns, setColumns] = useState<string[]>(DEFAULT_PLATFORM_AUDIT_COLUMNS);

  const load = useCallback(async () => {
    setLoading(true);
    const [governance, provisioning, reconcile] = await Promise.all([
      supabase.from("admin_audit_logs").select("*").order("created_at", { ascending: false }).limit(2000),
      supabase.from("provisioning_events").select("*").order("created_at", { ascending: false }).limit(1000),
      supabase.from("reconcile_audit_trail").select("*").order("created_at", { ascending: false }).limit(1000),
    ]);
    setLoading(false);
    if (governance.error) {
      toast.error("Unable to load platform audit", { description: "Platform admin access is required." });
      return;
    }
    setRows(mergeAuditTimelines(
      (governance.data ?? []) as unknown as PlatformAuditRow[],
      // deno-lint-ignore-next-line -- rows are typed by the generated client
      ((provisioning.data ?? []) as Parameters<typeof provisioningEventToAuditRow>[0][]).map(provisioningEventToAuditRow),
      ((reconcile.data ?? []) as Parameters<typeof reconcileTrailToAuditRow>[0][]).map(reconcileTrailToAuditRow),
    ));
  }, []);

  useEffect(() => { load(); }, [load]);

  const actions = useMemo(() => Array.from(new Set(rows.map((r) => r.action))).sort(), [rows]);
  const actors = useMemo(() => Array.from(new Set(rows.map(actorOf))).sort(), [rows]);
  const entityTypes = useMemo(() => Array.from(new Set(rows.map((r) => r.entity_type))).sort(), [rows]);
  const outcomes = useMemo(() => Array.from(new Set(rows.map((r) => r.outcome))).sort(), [rows]);

  const filtered = useMemo(() => {
    const { from, to } = resolveDateRange(preset, { from: customFrom, to: customTo });
    return filterPlatformAuditRows(rows, { source, search, action, actor, entityType, provider, outcome, from, to });
  }, [rows, source, search, action, actor, entityType, provider, outcome, preset, customFrom, customTo]);

  const toggleColumn = (key: string) =>
    setColumns((prev) => (prev.includes(key) ? prev.filter((c) => c !== key) : [...prev, key]));

  const exportCsv = () => {
    if (filtered.length === 0) return toast.error("Nothing to export");
    if (columns.length === 0) return toast.error("Select at least one column to export");
    const blob = new Blob([toPlatformAuditCsv(filtered, columns)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `platform-audit-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <DashboardLayout>
      <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="p-6 space-y-6">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-2xl font-semibold text-foreground flex items-center gap-2">
              <ClipboardList className="h-5 w-5 text-primary" /> Platform Audit
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              One timeline across governance, provisioning and VM lifecycle events — same filters, one export.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={load} disabled={loading}>
              {loading ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}
              Refresh
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm">
                  <Columns3 className="h-4 w-4 mr-2" /> Columns ({columns.length})
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuLabel>CSV columns</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {PLATFORM_AUDIT_COLUMNS.map((c) => (
                  <DropdownMenuCheckboxItem
                    key={c.key}
                    checked={columns.includes(c.key)}
                    onCheckedChange={() => toggleColumn(c.key)}
                    onSelect={(e) => e.preventDefault()}
                  >
                    {c.label}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button size="sm" onClick={exportCsv}>
              <Download className="h-4 w-4 mr-2" /> Export CSV
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search action, entity, actor or message…"
            className="max-w-xs"
            aria-label="Search platform audit"
          />
          <Select value={preset} onValueChange={(v) => setPreset(v as DatePreset)}>
            <SelectTrigger className="w-40" aria-label="Date range"><SelectValue placeholder="Date range" /></SelectTrigger>
            <SelectContent>
              {DATE_PRESETS.map((p) => <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>)}
            </SelectContent>
          </Select>
          {preset === "custom" && (
            <>
              <Input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="w-40" aria-label="From date" />
              <Input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="w-40" aria-label="To date" />
            </>
          )}
          <Select value={source} onValueChange={setSource}>
            <SelectTrigger className="w-44" aria-label="Timeline source"><SelectValue placeholder="Source" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All sources</SelectItem>
              {(Object.keys(AUDIT_SOURCE_LABEL) as AuditSource[]).map((s) => (
                <SelectItem key={s} value={s}>{AUDIT_SOURCE_LABEL[s]}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={action} onValueChange={setAction}>
            <SelectTrigger className="w-52" aria-label="Action"><SelectValue placeholder="Action" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All actions</SelectItem>
              {actions.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={entityType} onValueChange={setEntityType}>
            <SelectTrigger className="w-44" aria-label="Entity type"><SelectValue placeholder="Entity type" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All entities</SelectItem>
              {entityTypes.map((e) => <SelectItem key={e} value={e}>{e}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={actor} onValueChange={setActor}>
            <SelectTrigger className="w-48" aria-label="Performed by"><SelectValue placeholder="Performed by" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All actors</SelectItem>
              {actors.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={provider} onValueChange={setProvider}>
            <SelectTrigger className="w-36" aria-label="Cloud"><SelectValue placeholder="Cloud" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All clouds</SelectItem>
              {PROVIDERS.map((p) => <SelectItem key={p} value={p}>{p.toUpperCase()}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={outcome} onValueChange={setOutcome}>
            <SelectTrigger className="w-36" aria-label="Outcome"><SelectValue placeholder="Outcome" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All outcomes</SelectItem>
              {outcomes.map((o) => <SelectItem key={o} value={o}>{o}</SelectItem>)}
            </SelectContent>
          </Select>
          <span className="text-xs text-muted-foreground">{filtered.length} record(s)</span>
        </div>

        {filtered.length === 0 && !loading ? (
          <EmptyState
            icon={ClipboardList}
            title="No audit events match these filters"
            description="Try widening the date range or clearing the action and entity filters."
          />
        ) : (
          <div className="rounded-lg border border-border overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead>Outcome</TableHead>
                  <TableHead>Entity</TableHead>
                  <TableHead>Cloud</TableHead>
                  <TableHead>Actor</TableHead>
                  <TableHead>Message</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                      {new Date(r.created_at).toLocaleString()}
                    </TableCell>
                    <TableCell className="text-xs">
                      <Badge variant="outline" className="text-[10px]">{AUDIT_SOURCE_LABEL[sourceOf(r)]}</Badge>
                    </TableCell>
                    <TableCell className="text-xs font-mono">{r.action}</TableCell>
                    <TableCell>{outcomeBadge(r.outcome)}</TableCell>
                    <TableCell className="text-sm">
                      {r.entity_label ?? r.entity_id?.slice(0, 8) ?? "—"}
                      <span className="block text-[11px] text-muted-foreground">{r.entity_type}</span>
                    </TableCell>
                    <TableCell className="text-xs uppercase">{providerOf(r) ?? "—"}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{actorOf(r)}</TableCell>
                    <TableCell className="text-xs text-muted-foreground max-w-md truncate" title={r.message ?? ""}>
                      {r.message ?? "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </motion.div>
    </DashboardLayout>
  );
}
