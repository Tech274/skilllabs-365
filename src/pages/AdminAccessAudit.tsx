import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { supabase } from "@/integrations/supabase/client";
import { motion } from "framer-motion";
import { CheckCircle2, Download, KeyRound, Loader2, RefreshCw, ShieldCheck, X } from "lucide-react";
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
  created_at: string;
}

const PROVIDERS = ["aws", "azure", "gcp"];
const ACTIONS = ["assigned", "revoked", "updated"];

function csvEscape(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toAccessAuditCsv(rows: AccessAuditRow[]): string {
  const header = [
    "timestamp", "action", "provider", "template", "template_id",
    "assignee_type", "assignee_email", "assignee_id", "actor_email", "actor_id", "azure_identity",
  ];
  const lines = rows.map((r) => [
    r.created_at, r.action, r.provider ?? "", r.template_name ?? "", r.template_id,
    r.assignee_type, r.assignee_email ?? "", r.assignee_id ?? "",
    r.actor_email ?? "", r.actor_id ?? "", r.azure_object_id_present ? "present" : "missing",
  ].map(csvEscape).join(","));
  return [header.join(","), ...lines].join("\n");
}

export function filterAccessAuditRows(
  rows: AccessAuditRow[],
  opts: { search?: string; provider?: string; action?: string },
): AccessAuditRow[] {
  const q = (opts.search ?? "").trim().toLowerCase();
  return rows.filter((r) => {
    if (opts.provider && opts.provider !== "all" && r.provider !== opts.provider) return false;
    if (opts.action && opts.action !== "all" && r.action !== opts.action) return false;
    if (!q) return true;
    return [r.template_name, r.assignee_email, r.actor_email, r.assignee_id, r.actor_id, r.provider]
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

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase
      .from("template_access_audit")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(1000);
    setLoading(false);
    if (error) {
      toast.error("Unable to load access audit", { description: "Platform admin access is required." });
      return;
    }
    setRows((data ?? []) as AccessAuditRow[]);
  }, []);

  useEffect(() => { load(); }, [load]);

  const filtered = useMemo(
    () => filterAccessAuditRows(rows, { search, provider, action }),
    [rows, search, provider, action],
  );

  const exportCsv = () => {
    if (filtered.length === 0) return toast.error("Nothing to export");
    const blob = new Blob([toAccessAuditCsv(filtered)], { type: "text/csv;charset=utf-8" });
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
          <Select value={provider} onValueChange={setProvider}>
            <SelectTrigger className="w-36"><SelectValue placeholder="Cloud" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All clouds</SelectItem>
              {PROVIDERS.map((p) => <SelectItem key={p} value={p}>{p.toUpperCase()}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={action} onValueChange={setAction}>
            <SelectTrigger className="w-36"><SelectValue placeholder="Action" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All actions</SelectItem>
              {ACTIONS.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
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
                  <TableHead>Template</TableHead>
                  <TableHead>Learner / Org</TableHead>
                  <TableHead>Azure Identity</TableHead>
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
