import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ArrowRight, Loader2, Share2 } from "lucide-react";
import {
  groupLeads,
  listHandoffEvents,
  summarize,
  type HandoffLead,
  type HandoffSummary,
} from "@/lib/skilltrack-leads";

export function SkillTrackHandoffPanel() {
  const [summary, setSummary] = useState<HandoffSummary | null>(null);
  const [recent, setRecent] = useState<HandoffLead[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    listHandoffEvents(500)
      .then((events) => {
        if (!active) return;
        const leads = groupLeads(events);
        setSummary(summarize(events, leads));
        setRecent(leads.slice(0, 5));
      })
      .catch(() => {
        if (active) setSummary(null);
      })
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, []);

  const tiles = summary
    ? [
        { label: "Leads captured", value: summary.totalLeads },
        { label: "With phone", value: summary.withPhone },
        { label: "With SKU", value: summary.withSku },
        { label: "Last 24h", value: summary.last24h },
      ]
    : [];

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          <Share2 className="h-4 w-4 text-primary" /> SkillTrack Handoffs
        </CardTitle>
        <Button asChild variant="ghost" size="sm" className="gap-1">
          <Link to="/admin/skilltrack-leads">
            View all <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <div className="flex justify-center py-6">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : !summary || summary.totalEvents === 0 ? (
          <p className="text-sm text-muted-foreground py-4">
            No SkillTrack handoffs captured yet.
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {tiles.map((t) => (
                <div key={t.label} className="rounded-lg border border-border bg-muted/30 p-3">
                  <p className="text-xl font-bold text-foreground">{t.value}</p>
                  <p className="text-[11px] text-muted-foreground">{t.label}</p>
                </div>
              ))}
            </div>
            <div className="space-y-2">
              {recent.map((lead) => (
                <div
                  key={lead.key}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 px-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="text-sm text-foreground truncate">{lead.email || "Unknown email"}</p>
                    <p className="text-xs text-muted-foreground">
                      {lead.phone || "no phone"} · {new Date(lead.lastSeen).toLocaleString()}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {lead.skus.slice(0, 2).map((s) => (
                      <Badge key={s} variant="outline" className="text-[10px] font-mono">{s}</Badge>
                    ))}
                    {lead.certs.slice(0, 1).map((c) => (
                      <Badge key={c} variant="secondary" className="text-[10px]">{c}</Badge>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export default SkillTrackHandoffPanel;
