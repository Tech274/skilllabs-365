import { useEffect, useMemo, useRef, useState } from "react";
import { AreaChart, Area, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { RotateCcw, TicketCheck, AlertTriangle, Undo2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/EmptyState";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";
import { summariseSeatUsage, SEAT_EVENT_LABEL, SEAT_EVENT_STYLE, type SeatEvent } from "@/lib/seat-usage";
import type { AccessTemplate } from "@/lib/cloud-access";

interface Props {
  template: AccessTemplate;
  /** user_id -> display label, used to attribute each seat to a learner. */
  learnerNames: Record<string, string>;
  onChanged: () => void;
}

export function SeatUsagePanel({ template, learnerNames, onChanged }: Props) {
  const [events, setEvents] = useState<SeatEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [reactivateOpen, setReactivateOpen] = useState(false);
  const [newCeiling, setNewCeiling] = useState("");
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoading(true);
    const { data } = await supabase
      .from("template_seat_events")
      .select("*")
      .eq("template_id", template.id)
      .order("created_at", { ascending: false })
      .limit(500);
    setEvents((data ?? []) as SeatEvent[]);
    setLoading(false);
  };

  useEffect(() => { load(); }, [template.id, template.sessions_used, template.max_sessions]);

  // Keep the tiles, chart and ledger current while an admin watches the panel:
  // seats change whenever learners launch or their sessions end.
  const refreshRef = useRef(onChanged);
  refreshRef.current = onChanged;
  useEffect(() => {
    const tick = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      refreshRef.current();
      load();
    }, 15_000);
    return () => window.clearInterval(tick);
  }, [template.id]);

  const summary = useMemo(
    () => summariseSeatUsage(events, template.max_sessions ?? null, template.sessions_used ?? 0),
    [events, template.max_sessions, template.sessions_used],
  );

  const isExhausted =
    template.max_sessions !== null && (template.sessions_used ?? 0) >= (template.max_sessions ?? 0);

  const reactivate = async () => {
    const trimmed = newCeiling.trim();
    const max = trimmed === "" ? null : Number(trimmed);
    if (max !== null && (!Number.isInteger(max) || max < 1)) {
      return toast({ title: "Enter a whole number of sessions.", variant: "destructive" });
    }
    // Re-publishing without raising the ceiling leaves an empty pool: the next
    // learner is blocked and the template archives itself again.
    const used = template.sessions_used ?? 0;
    if (isExhausted && (max === null || max <= used)) {
      return toast({
        title: "Add more sessions first",
        description: `All ${used} sessions are used. Enter a new total higher than ${used} so learners can launch again.`,
        variant: "destructive",
      });
    }
    setSaving(true);
    const { data, error } = await supabase.rpc("reactivate_template_session_pool", {
      _template_id: template.id,
      _max_sessions: max,
      _target_status: "published",
      _reason: "Re-activated from seat usage panel",
    });
    setSaving(false);
    if (error) return toast({ title: "Could not re-activate", description: error.message, variant: "destructive" });
    const res = (data ?? {}) as { ok?: boolean; reason?: string; sessions_used?: number };
    if (!res.ok) {
      return toast({
        title: "Could not re-activate",
        description: res.reason === "ceiling_too_low"
          ? `Total sessions must be greater than the ${res.sessions_used} seats already used.`
          : "Template not found.",
        variant: "destructive",
      });
    }
    setReactivateOpen(false);
    setNewCeiling("");
    toast({ title: "Template re-activated", description: "Learners can launch sessions again. Usage history was kept." });
    onChanged();
    load();
  };

  const tiles = [
    { label: "Total seats", value: summary.total === null ? "Unlimited" : summary.total },
    { label: "Used", value: summary.used },
    { label: "Remaining", value: summary.remaining === null ? "∞" : summary.remaining },
    { label: "Times exhausted", value: summary.exhaustedDates.length },
  ];

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {tiles.map((t) => (
          <div key={t.label} className="rounded-xl border border-border bg-card p-4">
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground">{t.label}</p>
            <p className="text-2xl font-semibold text-foreground mt-1">{t.value}</p>
          </div>
        ))}
      </div>

      <div className="rounded-xl border border-border bg-card p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Seat usage over time</h3>
            <p className="text-xs text-muted-foreground">
              Cumulative seats used and remaining, day by day.
              {summary.lastExhaustedAt && (
                <> Last exhausted {new Date(summary.lastExhaustedAt).toLocaleString()}.</>
              )}
            </p>
          </div>
          {isExhausted && (
            <Button size="sm" onClick={() => setReactivateOpen(true)}>
              <RotateCcw className="h-3.5 w-3.5 mr-1.5" /> Re-activate template
            </Button>
          )}
        </div>

        {summary.series.length === 0 ? (
          <EmptyState
            icon={TicketCheck}
            title="No seat activity yet"
            description="Seat consumption is recorded here as soon as learners launch sessions from this template."
          />
        ) : (
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={summary.series}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border/40" />
                <XAxis dataKey="day" tick={{ fontSize: 11 }} stroke="hsl(var(--muted-foreground))" />
                <YAxis allowDecimals={false} tick={{ fontSize: 11 }} stroke="hsl(var(--muted-foreground))" />
                <Tooltip
                  contentStyle={{
                    background: "hsl(var(--card))",
                    border: "1px solid hsl(var(--border))",
                    borderRadius: 8, fontSize: 12,
                  }}
                />
                <Area type="monotone" dataKey="used" name="Used" stroke="hsl(var(--primary))" fill="hsl(var(--primary))" fillOpacity={0.18} />
                <Area type="monotone" dataKey="remaining" name="Remaining" stroke="hsl(var(--muted-foreground))" fill="transparent" />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        )}

        {summary.exhaustedDates.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            <span className="text-[11px] text-muted-foreground flex items-center gap-1">
              <AlertTriangle className="h-3 w-3 text-destructive" /> Exhausted on:
            </span>
            {summary.exhaustedDates.slice(-8).map((d) => (
              <Badge key={d} variant="outline" className="text-[10px] border-destructive/30 text-destructive">
                {new Date(d).toLocaleString()}
              </Badge>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-xl border border-border bg-card">
        <div className="p-4 border-b border-border/60">
          <h3 className="text-sm font-semibold text-foreground">Seat audit trail</h3>
          <p className="text-xs text-muted-foreground">
            Every consumption and release, per learner, region and timestamp.
          </p>
        </div>
        {loading ? (
          <p className="p-4 text-xs text-muted-foreground">Loading seat events…</p>
        ) : events.length === 0 ? (
          <div className="p-4">
            <EmptyState icon={Undo2} title="No seat events recorded" description="Launches and rollbacks will appear here." />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Event</TableHead>
                  <TableHead>Learner</TableHead>
                  <TableHead>Region</TableHead>
                  <TableHead className="text-right">Δ</TableHead>
                  <TableHead className="text-right">Used after</TableHead>
                  <TableHead>Reason</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {events.map((ev) => (
                  <TableRow key={ev.id}>
                    <TableCell className="text-xs whitespace-nowrap">{new Date(ev.created_at).toLocaleString()}</TableCell>
                    <TableCell>
                      <Badge variant="outline" className={`text-[10px] ${SEAT_EVENT_STYLE[ev.event_type] ?? ""}`}>
                        {SEAT_EVENT_LABEL[ev.event_type] ?? ev.event_type}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-xs">
                      {ev.user_id ? (learnerNames[ev.user_id] ?? ev.user_id.slice(0, 8)) : "—"}
                    </TableCell>
                    <TableCell className="text-xs">{ev.region ?? "—"}</TableCell>
                    <TableCell className="text-xs text-right tabular-nums">
                      {ev.seats_delta > 0 ? `+${ev.seats_delta}` : ev.seats_delta || "—"}
                    </TableCell>
                    <TableCell className="text-xs text-right tabular-nums">
                      {ev.sessions_used_after ?? "—"}
                      {ev.max_sessions ? ` / ${ev.max_sessions}` : ""}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground max-w-[260px] truncate">{ev.reason ?? "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      <Dialog open={reactivateOpen} onOpenChange={setReactivateOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>Re-activate template</DialogTitle></DialogHeader>
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">
              This publishes the template again so learners can launch sessions. The used counter
              ({template.sessions_used ?? 0}) is kept intact — raise the total to free up new seats.
            </p>
            <Label className="text-xs">
              {isExhausted
                ? `New total sessions (required — must be more than ${template.sessions_used ?? 0})`
                : `New total sessions (leave blank to keep ${template.max_sessions ?? "unlimited"})`}
            </Label>
            <Input
              type="number" min={(template.sessions_used ?? 0) + 1}
              placeholder={String((template.sessions_used ?? 0) + 10)}
              value={newCeiling}
              onChange={(e) => setNewCeiling(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setReactivateOpen(false)}>Cancel</Button>
            <Button onClick={reactivate} disabled={saving}>Re-activate</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
