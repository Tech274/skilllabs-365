import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { supabase } from "@/integrations/supabase/client";
import { motion } from "framer-motion";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CheckCircle2, Columns3, Download, KeyRound, Loader2, RefreshCw, ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

interface AccessAuditRow {
  id: string;
  template_id: string;
  template_name: string | null;
  provider: string | null;
  assignee_type: string;
  assignee_id: string | null;
  assignee_email: string | null;
  action: string;
  actor_id: string | null;
  actor_email: string | null;
  azure_object_id_present: boolean;
  gcp_principal_email_present: boolean;

  created_at: string;
  /** Resolved client-side from the parent access template. */
  region?: string | null;
}

const PROVIDERS = ["aws", "azure", "gcp"];
const ACTIONS = ["assigned", "revoked", "updated"];

export const DATE_PRESETS = [
  { value: "all", label: "All time", days: null },
  { value: "24h", label: "Last 24 hours", days: 1 },
  { value: "7d", label: "Last 7 days", days: 7 },
  { value: "30d", label: "Last 30 days", days: 30 },
  { value: "90d", label: "Last 90 days", days: 90 },
  { value: "custom", label: "Custom range", days: null },
] as const;

export type DatePreset = (typeof DATE_PRESETS)[number]["value"];

/** Resolve a preset (or an explicit custom range) into absolute ISO bounds. */
export function resolveDateRange(
  preset: DatePreset,
  custom: { from?: string; to?: string } = {},
  now: Date = new Date(),
): { from: Date | null; to: Date | null } {
  if (preset === "custom") {
    return {
      from: custom.from ? new Date(`${custom.from}T00:00:00`) : null,
      to: custom.to ? new Date(`${custom.to}T23:59:59.999`) : null,
    };
  }
  const days = DATE_PRESETS.find((p) => p.value === preset)?.days ?? null;
  if (!days) return { from: null, to: null };
  return { from: new Date(now.getTime() - days * 86_400_000), to: null };
}

export const AUDIT_COLUMNS = [
  { key: "created_at", label: "Timestamp", value: (r: AccessAuditRow) => r.created_at },
  { key: "action", label: "Action", value: (r: AccessAuditRow) => r.action },
  { key: "provider", label: "Cloud", value: (r: AccessAuditRow) => r.provider ?? "" },
  { key: "region", label: "Region", value: (r: AccessAuditRow) => r.region ?? "" },
  { key: "template_name", label: "Template", value: (r: AccessAuditRow) => r.template_name ?? "" },
  { key: "template_id", label: "Template ID", value: (r: AccessAuditRow) => r.template_id },
  { key: "assignee_type", label: "Assignee type", value: (r: AccessAuditRow) => r.assignee_type },
  { key: "assignee_email", label: "Learner email", value: (r: AccessAuditRow) => r.assignee_email ?? "" },
  { key: "assignee_id", label: "Learner ID", value: (r: AccessAuditRow) => r.assignee_id ?? "" },
  { key: "actor_email", label: "Actor email", value: (r: AccessAuditRow) => r.actor_email ?? "" },
  { key: "actor_id", label: "Actor ID", value: (r: AccessAuditRow) => r.actor_id ?? "" },
  { key: "azure_identity", label: "Azure identity", value: (r: AccessAuditRow) => (r.azure_object_id_present ? "present" : "missing") },
  { key: "gcp_identity", label: "GCP identity", value: (r: AccessAuditRow) => (r.gcp_principal_email_present ? "present" : "missing") },
] as const;


export const DEFAULT_AUDIT_COLUMNS = AUDIT_COLUMNS
  .filter((c) => c.key !== "template_id" && c.key !== "assignee_id" && c.key !== "actor_id")
  .map((c) => c.key as string);

function csvEscape(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toAccessAuditCsv(rows: AccessAuditRow[], columns: string[] = DEFAULT_AUDIT_COLUMNS): string {
  const selected = AUDIT_COLUMNS.filter((c) => columns.includes(c.key));
  const cols = selected.length > 0 ? selected : AUDIT_COLUMNS;
  const header = cols.map((c) => c.label).join(",");
  const lines = rows.map((r) => cols.map((c) => csvEscape(c.value(r))).join(","));
  return [header, ...lines].join("\n");
}

export function filterAccessAuditRows(
  rows: AccessAuditRow[],
  opts: {
    search?: string;
    provider?: string;
    action?: string;
    actor?: string;
    region?: string;
    from?: Date | null;
    to?: Date | null;
  },
): AccessAuditRow[] {
  const q = (opts.search ?? "").trim().toLowerCase();
  return rows.filter((r) => {
    if (opts.provider && opts.provider !== "all" && r.provider !== opts.provider) return false;
    if (opts.action && opts.action !== "all" && r.action !== opts.action) return false;
    if (opts.actor && opts.actor !== "all" && (r.actor_email ?? r.actor_id ?? "system") !== opts.actor) return false;
    if (opts.region && opts.region !== "all" && (r.region ?? "") !== opts.region) return false;
    const at = new Date(r.created_at).getTime();
    if (opts.from && at < opts.from.getTime()) return false;
    if (opts.to && at > opts.to.getTime()) return false;
    if (!q) return true;
    return [r.template_name, r.assignee_email, r.actor_email, r.assignee_id, r.actor_id, r.provider, r.region]
      .some((v) => (v ?? "").toString().toLowerCase().includes(q));
  });
}

/**
 * Admin view of who granted or revoked AWS / Azure / GCP cloud access template
 * entitlements, when, and whether the learner had an Azure identity at the time.
 */
export default function AdminAccessAudit() {
  const [rows, setRows] = useState<AccessAuditRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [provider, setProvider] = useState("all");
  const [action, setAction] = useState("all");
  const [actor, setActor] = useState("all");
  const [region, setRegion] = useState("all");
  const [preset, setPreset] = useState<DatePreset>("30d");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [columns, setColumns] = useState<string[]>(DEFAULT_AUDIT_COLUMNS);

  const load = useCallback(async () => {
    setLoading(true);
    const [{ data, error }, { data: templates }] = await Promise.all([
      supabase.from("template_access_audit").select("*").order("created_at", { ascending: false }).limit(1000),
      supabase.from("access_templates").select("id, region"),
    ]);
    setLoading(false);
    if (error) {
      toast.error("Unable to load access audit", { description: "Platform admin access is required." });
      return;
    }
    const regionById = new Map((templates ?? []).map((t) => [t.id, t.region]));
    setRows(((data ?? []) as AccessAuditRow[]).map((r) => ({ ...r, region: regionById.get(r.template_id) ?? null })));
  }, []);

  useEffect(() => { load(); }, [load]);

  const actors = useMemo(
    () => Array.from(new Set(rows.map((r) => r.actor_email ?? r.actor_id ?? "system"))).sort(),
    [rows],
  );
  const regions = useMemo(
    () => Array.from(new Set(rows.map((r) => r.region).filter((v): v is string => !!v))).sort(),
    [rows],
  );

  const filtered = useMemo(() => {
    const { from, to } = resolveDateRange(preset, { from: customFrom, to: customTo });
    return filterAccessAuditRows(rows, { search, provider, action, actor, region, from, to });
  }, [rows, search, provider, action, actor, region, preset, customFrom, customTo]);

  const toggleColumn = (key: string) => {
    setColumns((prev) => (prev.includes(key) ? prev.filter((c) => c !== key) : [...prev, key]));
  };

  const exportCsv = () => {
    if (filtered.length === 0) return toast.error("Nothing to export");
    if (columns.length === 0) return toast.error("Select at least one column to export");
    const blob = new Blob([toAccessAuditCsv(filtered, columns)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `cloud-access-audit-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <DashboardLayout>
      <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="p-6 space-y-6">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-2xl font-semibold text-foreground flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-primary" /> Cloud Access Audit
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Every AWS, Azure and GCP access template grant and revoke, with the admin who performed it.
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
                {AUDIT_COLUMNS.map((c) => (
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
            placeholder="Search learner, admin or template…"
            className="max-w-xs"
            aria-label="Search cloud access audit"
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
          <Select value={provider} onValueChange={setProvider}>
            <SelectTrigger className="w-36" aria-label="Cloud"><SelectValue placeholder="Cloud" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All clouds</SelectItem>
              {PROVIDERS.map((p) => <SelectItem key={p} value={p}>{p.toUpperCase()}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={action} onValueChange={setAction}>
            <SelectTrigger className="w-36" aria-label="Action"><SelectValue placeholder="Action" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All actions</SelectItem>
              {ACTIONS.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={actor} onValueChange={setActor}>
            <SelectTrigger className="w-48" aria-label="Performed by"><SelectValue placeholder="Performed by" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All admins</SelectItem>
              {actors.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={region} onValueChange={setRegion}>
            <SelectTrigger className="w-40" aria-label="Region"><SelectValue placeholder="Region" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All regions</SelectItem>
              {regions.map((r) => <SelectItem key={r} value={r}>{r}</SelectItem>)}
            </SelectContent>
          </Select>
          <span className="text-xs text-muted-foreground">{filtered.length} record(s)</span>
        </div>

        {filtered.length === 0 && !loading ? (
          <EmptyState icon={ShieldCheck} title="No access changes recorded" description="Grants and revokes on cloud access templates will appear here." />
        ) : (
          <div className="rounded-lg border border-border overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead>Cloud</TableHead>
                  <TableHead>Region</TableHead>
                  <TableHead>Template</TableHead>
                  <TableHead>Learner / Org</TableHead>
                  <TableHead>Azure Identity</TableHead>
                  <TableHead>GCP Identity</TableHead>

                  <TableHead>Performed by</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                      {new Date(r.created_at).toLocaleString()}
                    </TableCell>
                    <TableCell>
                      {r.action === "revoked" ? (
                        <Badge variant="outline" className="bg-destructive/10 text-destructive border-destructive/30 gap-1">
                          <X className="h-3 w-3" /> Revoked
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="bg-success/10 text-success border-success/30 gap-1">
                          <CheckCircle2 className="h-3 w-3" /> {r.action === "assigned" ? "Assigned" : "Updated"}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-xs uppercase">{r.provider ?? "—"}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{r.region ?? "—"}</TableCell>
                    <TableCell className="text-sm">{r.template_name ?? r.template_id.slice(0, 8)}</TableCell>
                    <TableCell className="text-sm">
                      {r.assignee_email ?? r.assignee_id?.slice(0, 8) ?? r.assignee_type}
                      <span className="block text-[11px] text-muted-foreground">{r.assignee_type}</span>
                    </TableCell>
                    <TableCell>
                      {r.provider === "azure" ? (
                        r.azure_object_id_present ? (
                          <Badge variant="outline" className="bg-success/10 text-success border-success/30 gap-1">
                            <KeyRound className="h-3 w-3" /> Present
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="bg-destructive/10 text-destructive border-destructive/30">
                            Missing
                          </Badge>
                        )
                      ) : (
                        <span className="text-xs text-muted-foreground">Not required</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {r.provider === "gcp" ? (
                        r.gcp_principal_email_present ? (
                          <Badge variant="outline" className="bg-success/10 text-success border-success/30 gap-1">
                            <KeyRound className="h-3 w-3" /> Principal saved
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="bg-warning/10 text-warning border-warning/30">
                            May be required
                          </Badge>
                        )
                      ) : (
                        <span className="text-xs text-muted-foreground">Not required</span>
                      )}
                    </TableCell>

                    <TableCell className="text-xs text-muted-foreground">
                      {r.actor_email ?? r.actor_id?.slice(0, 8) ?? "system"}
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
