import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { DashboardLayout } from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/EmptyState";
import { toast } from "@/hooks/use-toast";
import { Download, Loader2, RefreshCw, Share2, Users } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import {
  certificationRows,
  downloadCsv,
  groupLeads,
  invoiceRows,
  listHandoffEvents,
  summarize,
  toCsv,
  type HandoffEvent,
} from "@/lib/skilltrack-leads";
import { grantStateFor, type ApprovalStatus } from "@/lib/access-grants";
import { SkuMappingManager } from "@/components/SkuMappingManager";

export default function AdminSkillTrackLeads() {
  const [events, setEvents] = useState<HandoffEvent[]>([]);
  const [grantStates, setGrantStates] = useState<Map<string, ApprovalStatus | "none">>(new Map());
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");

  const load = async () => {
    setLoading(true);
    try {
      const [rows, grants] = await Promise.all([
        listHandoffEvents(1000),
        supabase.from("manual_access_grants").select("user_id, active, approval_status"),
      ]);
      setEvents(rows);
      const byUser = new Map<string, { active: boolean; approval_status: ApprovalStatus }[]>();
      for (const g of grants.data ?? []) {
        const list = byUser.get(g.user_id) ?? [];
        list.push({ active: g.active, approval_status: g.approval_status as ApprovalStatus });
        byUser.set(g.user_id, list);
      }
      setGrantStates(new Map([...byUser].map(([k, v]) => [k, grantStateFor(v)])));
    } catch (err) {
      toast({
        title: "Could not load handoffs",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const term = search.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      !term
        ? events
        : events.filter((e) =>
            [e.email, e.phone, e.sku, e.cert, e.lead, e.invoice]
              .filter(Boolean)
              .some((v) => String(v).toLowerCase().includes(term)),
          ),
    [events, term],
  );

  const leads = useMemo(() => groupLeads(filtered), [filtered]);
  const invoices = useMemo(() => invoiceRows(filtered), [filtered]);
  const certs = useMemo(() => certificationRows(filtered), [filtered]);
  const summary = useMemo(() => summarize(filtered, leads), [filtered, leads]);

  const exportLeads = () => {
    downloadCsv(
      `skillhub-labs-leads-${new Date().toISOString().slice(0, 10)}.csv`,
      toCsv(
        leads.map((l) => ({
          email: l.email ?? "",
          phone: l.phone ?? "",
          skus: l.skus.join(" | "),
          certifications: l.certs.join(" | "),
          lead_refs: l.leads.join(" | "),
          invoices: l.invoices.join(" | "),
          signed_up: l.user_id ? "yes" : "no",
          lab_access: l.user_id ? grantStates.get(l.user_id) ?? "none" : "not signed up",
          first_seen: l.firstSeen,
          last_seen: l.lastSeen,
          events: l.events,
        })),
      ),
    );
  };

  const tiles = [
    { label: "Leads", value: summary.totalLeads },
    { label: "Captures", value: summary.totalEvents },
    { label: "With phone", value: summary.withPhone },
    { label: "With invoice", value: summary.withInvoice },
    { label: "Signed up", value: summary.signedIn },
    { label: "Last 24h", value: summary.last24h },
  ];

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-foreground flex items-center gap-2">
              <Share2 className="h-5 w-5 text-primary" /> SkillHub Labs Handoffs
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Leads, invoices and certifications captured from partner deep links
            </p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={load} disabled={loading} className="gap-1.5">
              <RefreshCw className="h-3.5 w-3.5" /> Refresh
            </Button>
            <Button size="sm" onClick={exportLeads} disabled={leads.length === 0} className="gap-1.5">
              <Download className="h-3.5 w-3.5" /> Export CSV
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
          {tiles.map((t) => (
            <Card key={t.label}>
              <CardContent className="p-4">
                <p className="text-2xl font-bold text-foreground">{t.value}</p>
                <p className="text-xs text-muted-foreground">{t.label}</p>
              </CardContent>
            </Card>
          ))}
        </div>

        <Input
          placeholder="Search email, phone, SKU, certification or invoice"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="max-w-md"
        />

        {loading ? (
          <div className="flex justify-center py-20">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : events.length === 0 ? (
          <EmptyState
            icon={Share2}
            title="No handoffs captured yet"
            description="Learners arriving through partner links with lead, SKU or invoice details will appear here."
          />
        ) : (
          <Tabs defaultValue="leads">
            <TabsList>
              <TabsTrigger value="leads">Leads ({leads.length})</TabsTrigger>
              <TabsTrigger value="invoices">Invoices ({invoices.length})</TabsTrigger>
              <TabsTrigger value="certs">Certifications ({certs.length})</TabsTrigger>
              <TabsTrigger value="skus">SKU mapping</TabsTrigger>
            </TabsList>

            <TabsContent value="leads" className="mt-4">
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">Captured learners</CardTitle>
                </CardHeader>
                <CardContent className="p-0">
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-border bg-muted/30 text-xs text-muted-foreground">
                          <th className="text-left p-3">Email</th>
                          <th className="text-left p-3">Phone</th>
                          <th className="text-left p-3">SKUs</th>
                          <th className="text-left p-3">Certification</th>
                          <th className="text-left p-3">Invoice</th>
                          <th className="text-center p-3">Lab access</th>
                          <th className="text-left p-3">Last seen</th>
                        </tr>
                      </thead>
                      <tbody>
                        {leads.map((l) => {
                          const state = l.user_id ? grantStates.get(l.user_id) ?? "none" : null;
                          return (
                            <tr key={l.key} className="border-b border-border/50 hover:bg-muted/20">
                              <td className="p-3 text-foreground">{l.email || "—"}</td>
                              <td className="p-3 text-muted-foreground">{l.phone || "—"}</td>
                              <td className="p-3">
                                <div className="flex flex-wrap gap-1">
                                  {l.skus.length === 0 ? "—" : l.skus.map((s) => (
                                    <Badge key={s} variant="outline" className="text-[10px] font-mono">{s}</Badge>
                                  ))}
                                </div>
                              </td>
                              <td className="p-3 text-muted-foreground">{l.certs.join(", ") || "—"}</td>
                              <td className="p-3 font-mono text-xs text-muted-foreground">{l.invoices.join(", ") || "—"}</td>
                              <td className="text-center p-3">
                                {!l.user_id ? (
                                  <Badge variant="outline" className="text-[10px]">Not signed up</Badge>
                                ) : state === "approved" ? (
                                  <Badge variant="outline" className="text-[10px] text-success border-success/30">Approved</Badge>
                                ) : state === "denied" ? (
                                  <Badge variant="outline" className="text-[10px] text-destructive border-destructive/30">Denied</Badge>
                                ) : state === "pending" ? (
                                  <Badge variant="outline" className="text-[10px] text-warning border-warning/30">Pending</Badge>
                                ) : (
                                  <Badge variant="outline" className="text-[10px] text-muted-foreground">No grant</Badge>
                                )}
                              </td>
                              <td className="p-3 text-muted-foreground">{new Date(l.lastSeen).toLocaleString()}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </CardContent>
              </Card>
              <p className="text-xs text-muted-foreground mt-3 flex items-center gap-1.5">
                <Users className="h-3.5 w-3.5" /> Grant or revoke lab access from{" "}
                <Link to="/users" className="text-primary hover:underline">User Management</Link>.
              </p>
            </TabsContent>

            <TabsContent value="invoices" className="mt-4">
              <Card>
                <CardContent className="p-0">
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-border bg-muted/30 text-xs text-muted-foreground">
                          <th className="text-left p-3">Invoice</th>
                          <th className="text-left p-3">Email</th>
                          <th className="text-left p-3">Phone</th>
                          <th className="text-left p-3">SKUs</th>
                          <th className="text-left p-3">Certification</th>
                          <th className="text-left p-3">Last seen</th>
                        </tr>
                      </thead>
                      <tbody>
                        {invoices.map((r) => (
                          <tr key={r.invoice} className="border-b border-border/50 hover:bg-muted/20">
                            <td className="p-3 font-mono text-xs text-foreground">{r.invoice}</td>
                            <td className="p-3 text-muted-foreground">{r.email || "—"}</td>
                            <td className="p-3 text-muted-foreground">{r.phone || "—"}</td>
                            <td className="p-3 text-muted-foreground">{r.skus.join(", ") || "—"}</td>
                            <td className="p-3 text-muted-foreground">{r.certs.join(", ") || "—"}</td>
                            <td className="p-3 text-muted-foreground">{new Date(r.lastSeen).toLocaleString()}</td>
                          </tr>
                        ))}
                        {invoices.length === 0 && (
                          <tr><td colSpan={6} className="p-8 text-center text-muted-foreground">No invoice references captured.</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="certs" className="mt-4">
              <Card>
                <CardContent className="p-0">
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-border bg-muted/30 text-xs text-muted-foreground">
                          <th className="text-left p-3">Certification</th>
                          <th className="text-center p-3">Learners</th>
                          <th className="text-left p-3">SKUs</th>
                          <th className="text-center p-3">Invoices</th>
                          <th className="text-left p-3">Last seen</th>
                        </tr>
                      </thead>
                      <tbody>
                        {certs.map((r) => (
                          <tr key={r.cert} className="border-b border-border/50 hover:bg-muted/20">
                            <td className="p-3 text-foreground">{r.cert}</td>
                            <td className="text-center p-3 font-mono">{r.learners.length}</td>
                            <td className="p-3 text-muted-foreground">{r.skus.join(", ") || "—"}</td>
                            <td className="text-center p-3 font-mono">{r.invoices.length}</td>
                            <td className="p-3 text-muted-foreground">{new Date(r.lastSeen).toLocaleString()}</td>
                          </tr>
                        ))}
                        {certs.length === 0 && (
                          <tr><td colSpan={5} className="p-8 text-center text-muted-foreground">No certifications captured.</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="skus" className="mt-4">
              <SkuMappingManager />
            </TabsContent>
          </Tabs>
        )}
      </div>
    </DashboardLayout>
  );
}
