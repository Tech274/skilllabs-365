// Downloadable per-session cost report for a lab instance.
//
// Covers active and completed sessions: resource tags, hour-by-hour breakdown,
// instance type / price model / hourly rate, and the session total. Exports as
// CSV, JSON or PDF.
import { drawBrandHeader, drawBrandFooter } from "@/lib/pdf-brand";
import { BRAND } from "@/lib/brand";
import { useState } from "react";
import { Download, FileJson, FileSpreadsheet, FileText, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";

interface Props {
  vmId: string;
  sessionId?: string | null;
  className?: string;
}

interface HourBucket {
  hour_start: string;
  hours: number;
  rate: number;
  cost: number;
}

interface CostReport {
  generated_at: string;
  vm_id: string;
  session_id: string | null;
  provider: string;
  region: string;
  instance_type: string;
  instance_id: string | null;
  price_model: string;
  currency: string;
  hourly_rate: number;
  started_at: string;
  ended_at: string | null;
  still_running: boolean;
  total_hours: number;
  total_cost: number;
  tags: Record<string, string>;
  breakdown: HourBucket[];
}

function bucketHours(start: Date, end: Date, rate: number): HourBucket[] {
  const out: HourBucket[] = [];
  let cursor = new Date(start);
  let guard = 0;
  while (cursor < end && guard++ < 24 * 31) {
    const next = new Date(cursor);
    next.setUTCMinutes(0, 0, 0);
    next.setUTCHours(next.getUTCHours() + 1);
    const sliceEnd = next < end ? next : end;
    const hours = (sliceEnd.getTime() - cursor.getTime()) / 3_600_000;
    if (hours > 0) {
      out.push({
        hour_start: cursor.toISOString(),
        hours: Number(hours.toFixed(4)),
        rate,
        cost: Number((hours * rate).toFixed(4)),
      });
    }
    cursor = sliceEnd;
  }
  return out;
}

async function buildReport({ vmId, sessionId }: Props): Promise<CostReport> {
  const { data: vm } = await supabase.from("virtual_machines").select("*").eq("id", vmId).maybeSingle();
  if (!vm) throw new Error("VM record not found.");

  const vmRow = vm as Record<string, unknown>;
  const provider = String(vmRow.provider ?? "azure");

  let tags = (vmRow.resource_tags as Record<string, string> | null) ?? {};
  let instanceType = String(vmRow.vm_size ?? "");
  let rate = Number(vmRow.hourly_rate ?? 0);
  let liveEnd: Date | null = null;

  if (provider === "aws") {
    const { data: obs } = await supabase.functions.invoke("aws-observability", {
      body: { vm_id: vmId, include_console: false },
    });
    if (obs && !obs.error) {
      tags = obs.tags ?? tags;
      instanceType = obs.instance?.instance_type ?? instanceType;
      rate = Number(obs.cost?.hourly_rate ?? rate);
      if (obs.cost?.accruing) liveEnd = new Date();
    }
  }

  let session: Record<string, unknown> | null = null;
  if (sessionId) {
    const { data } = await supabase.from("sessions").select("*").eq("id", sessionId).maybeSingle();
    session = (data as Record<string, unknown>) ?? null;
  }

  const startedAt = new Date(String(session?.started_at ?? vmRow.created_at));
  const running = ["running", "provisioning"].includes(String(vmRow.status));
  const endedAt = session?.ended_at
    ? new Date(String(session.ended_at))
    : running
    ? (liveEnd ?? new Date())
    : new Date(String(vmRow.updated_at ?? Date.now()));

  const breakdown = bucketHours(startedAt, endedAt, rate);
  const totalHours = breakdown.reduce((a, b) => a + b.hours, 0);

  return {
    generated_at: new Date().toISOString(),
    vm_id: vmId,
    session_id: sessionId ?? null,
    provider,
    region: String(vmRow.region ?? ""),
    instance_type: instanceType,
    instance_id: (vmRow.azure_vm_id as string | null) ?? null,
    price_model: provider === "aws" ? "on-demand" : "pay-as-you-go",
    currency: String(vmRow.cost_currency ?? "USD"),
    hourly_rate: rate,
    started_at: startedAt.toISOString(),
    ended_at: session?.ended_at ? String(session.ended_at) : running ? null : endedAt.toISOString(),
    still_running: running,
    total_hours: Number(totalHours.toFixed(4)),
    total_cost: Number((totalHours * rate).toFixed(4)),
    tags,
    breakdown,
  };
}

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function toCsv(r: CostReport): string {
  const meta = [
    ["Report generated", r.generated_at],
    ["VM record", r.vm_id],
    ["Session", r.session_id ?? "—"],
    ["Provider", r.provider],
    ["Region", r.region],
    ["Instance type", r.instance_type],
    ["Instance id", r.instance_id ?? "—"],
    ["Price model", r.price_model],
    ["Hourly rate", `${r.currency} ${r.hourly_rate}`],
    ["Started", r.started_at],
    ["Ended", r.ended_at ?? "still running"],
    ["Total hours", String(r.total_hours)],
    ["Total cost", `${r.currency} ${r.total_cost}`],
  ];
  const tagRows = Object.entries(r.tags).map(([k, v]) => ["Tag: " + k, v]);
  const esc = (v: string) => `"${String(v).replace(/"/g, '""')}"`;
  return [
    ...meta.map((row) => row.map(esc).join(",")),
    ...tagRows.map((row) => row.map(esc).join(",")),
    "",
    "hour_start,hours,rate,cost",
    ...r.breakdown.map((b) => [b.hour_start, b.hours, b.rate, b.cost].join(",")),
  ].join("\n");
}

export function SessionCostReport({ vmId, sessionId, className }: Props) {
  const [busy, setBusy] = useState<"csv" | "json" | "pdf" | null>(null);
  const slug = vmId.slice(0, 8);

  const run = async (kind: "csv" | "json" | "pdf") => {
    setBusy(kind);
    try {
      const report = await buildReport({ vmId, sessionId });
      const name = `session-cost-${slug}-${Date.now()}`;

      if (kind === "json") {
        download(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }), `${name}.json`);
      } else if (kind === "csv") {
        download(new Blob([toCsv(report)], { type: "text/csv" }), `${name}.csv`);
      } else {
        const { jsPDF } = await import("jspdf");
        const doc = new jsPDF({ unit: "pt", format: "a4" });
        const margin = 40;
        const width = doc.internal.pageSize.getWidth() - margin * 2;
        let y = margin;
        const line = (text: string, size = 10, bold = false) => {
          doc.setFontSize(size);
          doc.setFont("helvetica", bold ? "bold" : "normal");
          for (const chunk of doc.splitTextToSize(text, width) as string[]) {
            if (y > doc.internal.pageSize.getHeight() - margin) { doc.addPage(); y = margin; }
            doc.text(chunk, margin, y);
            y += size + 4;
          }
        };

        y = await drawBrandHeader(doc, "Lab Session Cost Report", margin);
        line(`{BRAND.name} · Generated ${new Date(report.generated_at).toLocaleString()}`);
        y += 8;

        line("Session", 12, true);
        line(
          `VM record: ${report.vm_id}\nSession: ${report.session_id ?? "—"}\nProvider: ${report.provider}\n` +
          `Region: ${report.region}\nInstance: ${report.instance_type} (${report.instance_id ?? "—"})\n` +
          `Price model: ${report.price_model}\nRate: ${report.currency} ${report.hourly_rate}/hour\n` +
          `Started: ${new Date(report.started_at).toLocaleString()}\n` +
          `Ended: ${report.ended_at ? new Date(report.ended_at).toLocaleString() : "still running"}`,
        );
        y += 6;

        line("Resource tags", 12, true);
        const tagEntries = Object.entries(report.tags);
        line(tagEntries.length ? tagEntries.map(([k, v]) => `${k} = ${v}`).join("\n") : "No tags recorded.");
        y += 6;

        line("Hourly breakdown", 12, true);
        if (!report.breakdown.length) line("No billable time recorded.");
        report.breakdown.forEach((b) =>
          line(`${new Date(b.hour_start).toLocaleString()} — ${b.hours.toFixed(2)}h × ${report.currency} ${b.rate} = ${report.currency} ${b.cost.toFixed(4)}`)
        );
        y += 8;

        line(`Total: ${report.total_hours.toFixed(2)} hours — ${report.currency} ${report.total_cost.toFixed(2)}`, 12, true);

        drawBrandFooter(doc, margin);
        download(doc.output("blob"), `${name}.pdf`);
      }
      toast({ title: "Cost report exported", description: `Downloaded as ${kind.toUpperCase()}.` });
    } catch (err) {
      toast({
        title: "Export failed",
        description: err instanceof Error ? err.message : "Could not build the cost report.",
        variant: "destructive",
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={className}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <Download className="h-3 w-3" /> Cost report
        </span>
        <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => run("csv")}>
          {busy === "csv" ? <Loader2 className="h-3 w-3 animate-spin" /> : <FileSpreadsheet className="h-3 w-3" />}
          CSV
        </Button>
        <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => run("json")}>
          {busy === "json" ? <Loader2 className="h-3 w-3 animate-spin" /> : <FileJson className="h-3 w-3" />}
          JSON
        </Button>
        <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => run("pdf")}>
          {busy === "pdf" ? <Loader2 className="h-3 w-3 animate-spin" /> : <FileText className="h-3 w-3" />}
          PDF
        </Button>
      </div>
    </div>
  );
}
