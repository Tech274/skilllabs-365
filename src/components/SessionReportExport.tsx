import { drawBrandHeader, drawBrandFooter } from "@/lib/pdf-brand";
import { BRAND } from "@/lib/brand";
import { useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { toast } from "@/hooks/use-toast";
import { FileJson, FileText, Loader2 } from "lucide-react";
import type { GuacLaunchStep } from "@/components/GuacSessionTimeline";
import type { SessionHealthSnapshot } from "@/components/SessionHealthBadge";

interface Props {
  vmId?: string | null;
  sessionId?: string | null;
  labTemplateId?: string | null;
  steps: GuacLaunchStep[];
  health?: SessionHealthSnapshot;
  className?: string;
}

interface ReportPayload {
  generatedAt: string;
  vm: Record<string, unknown> | null;
  labTemplate: Record<string, unknown> | null;
  imageDefinition: Record<string, unknown> | null;
  sessionHealth: SessionHealthSnapshot | null;
  launchSteps: GuacLaunchStep[];
  lastBackendError: string | null;
  sessionEvents: Array<Record<string, unknown>>;
  provisioningEvents: Array<Record<string, unknown>>;
}

async function buildReport(props: Props): Promise<ReportPayload> {
  const { vmId, sessionId, labTemplateId, steps, health } = props;

  const [vmRes, sessionEventsRes, provRes] = await Promise.all([
    vmId
      ? supabase.from("virtual_machines").select("*").eq("id", vmId).maybeSingle()
      : Promise.resolve({ data: null }),
    sessionId
      ? supabase
          .from("session_events")
          .select("created_at, event_type, event_data")
          .eq("session_id", sessionId)
          .order("created_at", { ascending: true })
          .limit(200)
      : Promise.resolve({ data: [] }),
    vmId
      ? supabase
          .from("provisioning_events")
          .select("created_at, step, status, message, source, duration_ms, correlation_id, detail")
          .eq("vm_id", vmId)
          .order("created_at", { ascending: true })
          .limit(200)
      : Promise.resolve({ data: [] }),
  ]);

  const vm = (vmRes as { data: Record<string, unknown> | null }).data;
  const templateId = labTemplateId ?? (vm?.lab_template_id as string | null) ?? null;

  let labTemplate: Record<string, unknown> | null = null;
  if (templateId) {
    const { data } = await supabase.from("lab_templates").select("*").eq("id", templateId).maybeSingle();
    labTemplate = (data as Record<string, unknown>) ?? null;
  }

  const provEvents = ((provRes as { data: Array<Record<string, unknown>> | null }).data ?? []);
  const lastFailedStep = [...steps].reverse().find((s) => s.status === "failed")?.message ?? null;
  const lastFailedProv = [...provEvents].reverse().find((e) => String(e.status).toLowerCase() === "failed");

  return {
    generatedAt: new Date().toISOString(),
    vm,
    labTemplate,
    imageDefinition: labTemplate
      ? {
          gallery_image_id: labTemplate.gallery_image_id ?? null,
          gallery_image_label: labTemplate.gallery_image_label ?? null,
          os_image: labTemplate.os_image ?? null,
          protocol: labTemplate.protocol ?? null,
          vm_size: labTemplate.vm_size ?? null,
          provider_account_id: labTemplate.provider_account_id ?? null,
        }
      : null,
    sessionHealth: health ?? null,
    launchSteps: steps,
    lastBackendError: lastFailedStep ?? (lastFailedProv?.message as string | undefined) ?? null,
    sessionEvents: ((sessionEventsRes as { data: Array<Record<string, unknown>> | null }).data ?? []),
    provisioningEvents: provEvents,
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

export function SessionReportExport(props: Props) {
  const [busy, setBusy] = useState<"json" | "pdf" | null>(null);
  const slug = (props.vmId ?? "session").slice(0, 8);

  const run = async (kind: "json" | "pdf") => {
    setBusy(kind);
    try {
      const report = await buildReport(props);
      if (kind === "json") {
        download(
          new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }),
          `session-troubleshooting-${slug}-${Date.now()}.json`,
        );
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

        y = await drawBrandHeader(doc, "Lab Session Troubleshooting Report", margin);
        line(`{BRAND.name} · Generated ${new Date(report.generatedAt).toLocaleString()}`);
        y += 8;

        line("Virtual machine", 12, true);
        const vm = report.vm;
        line(vm
          ? `ID: ${vm.id}\nStatus: ${vm.status}\nSize: ${vm.vm_size}\nRegion: ${vm.region}\nPrivate IP: ${vm.private_ip ?? "—"}\nIdle: ${vm.idle_minutes ?? 0}m\nUpdated: ${vm.updated_at ?? "—"}`
          : "No VM record available.");
        y += 6;

        line("Session health", 12, true);
        const h = report.sessionHealth;
        line(h
          ? `State: ${h.health}\nSession: ${h.sessionId ?? "—"}\nIdle minutes: ${h.idleMinutes}\nReconnects: ${h.reconnects} · Disconnects: ${h.disconnects}\nLast activity: ${h.lastActivityAt ?? "—"}\nDisconnect reason: ${h.disconnectReason ?? "—"}`
          : "No live session health captured.");
        y += 6;

        line("Image definition", 12, true);
        const img = report.imageDefinition;
        line(img
          ? `Label: ${img.gallery_image_label ?? "Default marketplace image"}\nARM id: ${img.gallery_image_id ?? "—"}\nOS image: ${img.os_image ?? "—"}\nProtocol: ${img.protocol ?? "—"}\nVM size: ${img.vm_size ?? "—"}`
          : "No lab template linked.");
        y += 6;

        line("Last backend error", 12, true);
        line(report.lastBackendError ?? "None recorded.");
        y += 6;

        line("Launch steps", 12, true);
        if (report.launchSteps.length === 0) line("No client launch steps recorded.");
        report.launchSteps.forEach((s) => line(
          `[${new Date(s.at).toLocaleTimeString()}] ${s.label} — ${s.status}${s.message ? `: ${s.message}` : ""}`,
        ));
        y += 6;

        line("Gateway session events", 12, true);
        if (report.sessionEvents.length === 0) line("No gateway events recorded.");
        report.sessionEvents.forEach((e) => line(
          `[${new Date(String(e.created_at)).toLocaleTimeString()}] ${String(e.event_type).replace(/_/g, " ")}`,
        ));
        y += 6;

        line("Provisioning events", 12, true);
        if (report.provisioningEvents.length === 0) line("No provisioning events recorded.");
        report.provisioningEvents.forEach((e) => line(
          `[${new Date(String(e.created_at)).toLocaleTimeString()}] ${e.step} — ${e.status}${e.message ? `: ${e.message}` : ""}`,
        ));

        drawBrandFooter(doc, margin);
        download(doc.output("blob"), `session-troubleshooting-${slug}-${Date.now()}.pdf`);
      }
      toast({ title: "Report exported", description: `Troubleshooting report downloaded as ${kind.toUpperCase()}.` });
    } catch (err) {
      toast({
        title: "Export failed",
        description: err instanceof Error ? err.message : "Could not build the troubleshooting report.",
        variant: "destructive",
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={props.className}>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => run("json")}>
          {busy === "json" ? <Loader2 className="h-3 w-3 animate-spin" /> : <FileJson className="h-3 w-3" />}
          Export JSON
        </Button>
        <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => run("pdf")}>
          {busy === "pdf" ? <Loader2 className="h-3 w-3 animate-spin" /> : <FileText className="h-3 w-3" />}
          Export PDF
        </Button>
      </div>
    </div>
  );
}
