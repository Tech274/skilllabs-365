import { DashboardLayout } from "@/components/DashboardLayout";
import { errorMessage } from "@/lib/edge-error";
import { motion } from "framer-motion";
import { useEffect, useState } from "react";
import {
  Monitor, Terminal, Play, Loader2, Clock, History, CheckCircle2, AlertCircle,
  Cloud, ArrowRight,
} from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { ProvisioningErrorPanel } from "@/components/ProvisioningErrorPanel";
import { readFunctionError } from "@/lib/function-error";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import type { Tables } from "@/integrations/supabase/types";
import { AiChatPanel } from "@/components/AiChatPanel";
import { ProvisioningProgress } from "@/components/ProvisioningProgress";
import { AwsNetworkPreflight } from "@/components/AwsNetworkPreflight";
import { useProvisioning } from "@/hooks/use-provisioning";
import { estimateLabCost } from "@/lib/azure-pricing";
import { idempotencyHeaders, resetIdempotency } from "@/lib/idempotency";
import { RequestAccessDialog } from "@/components/RequestAccessDialog";
import { VmLabReadinessNotice } from "@/components/VmLabReadinessNotice";
import { isVmBindingBlocked, type VmBindingBlockedPayload } from "@/lib/vm-lab-readiness";
import { WorkspacesSection } from "@/components/WorkspacesSection";

type LabTemplate = Tables<"lab_templates">;
type Session = Tables<"sessions">;
type AccessTemplate = Tables<"access_templates">;

export default function StudentDashboard() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const provisioning = useProvisioning();
  const [labs, setLabs] = useState<LabTemplate[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [cloudTemplates, setCloudTemplates] = useState<AccessTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [requestOpen, setRequestOpen] = useState(false);

  const [launchErrors, setLaunchErrors] = useState<Record<string, string>>({});
  const [launchErrorPayloads, setLaunchErrorPayloads] = useState<Record<string, { missing_fields?: string[]; setting?: string; suggestion?: string } | null>>({});
  // Provider binding blocks are an admin configuration gap, not a lab failure —
  // they get a checklist instead of a red provisioning error.
  const [bindingBlocks, setBindingBlocks] = useState<Record<string, VmBindingBlockedPayload | null>>({});

  useEffect(() => {
    if (!user) return;
    const load = async () => {
      // 1. Assigned VM labs only — never query all published templates.
      const { data: assignments } = await supabase
        .from("student_lab_assignments")
        .select("lab_template_id")
        .eq("student_id", user.id)
        .is("revoked_at", null);

      const assignedIds = (assignments ?? []).map(a => a.lab_template_id);

      const [labRes, sessionRes, cloudRes] = await Promise.all([
        assignedIds.length > 0
          ? supabase.from("lab_templates").select("*").in("id", assignedIds).eq("status", "published").order("name")
          : Promise.resolve({ data: [] as LabTemplate[] }),
        supabase.from("sessions").select("*").eq("user_id", user.id).order("started_at", { ascending: false }),
        supabase.from("access_templates").select("*").eq("status", "published").order("name"),
      ]);

      setLabs(labRes.data ?? []);
      setSessions(sessionRes.data ?? []);
      setCloudTemplates(cloudRes.data ?? []);
      setLoading(false);
    };
    load();
  }, [user]);

  const handleLaunchLab = async (lab: LabTemplate) => {
    setLaunchingId(lab.id);
    setLaunchErrors((prev) => ({ ...prev, [lab.id]: "" }));
    try {
      const { data, error } = await supabase.functions.invoke("provision-lab", {
        body: { lab_template_id: lab.id },
        headers: idempotencyHeaders(`provision:${lab.id}`),
      });
      if (error || data?.error) {
        if (data?.error) setLaunchErrorPayloads((prev) => ({ ...prev, [lab.id]: data }));
        if (isVmBindingBlocked(data)) {
          resetIdempotency(`provision:${lab.id}`);
          setBindingBlocks((prev) => ({ ...prev, [lab.id]: data as VmBindingBlockedPayload }));
          setLaunchErrors((prev) => ({ ...prev, [lab.id]: "" }));
          toast({ title: "Lab not ready", description: "Your administrator still has to finish configuring this lab.", variant: "destructive" });
          return;
        }
        throw new Error(await readFunctionError(error, data));
      }
      setBindingBlocks((prev) => ({ ...prev, [lab.id]: null }));

      if (data.status === "running") {
        toast({ title: "VM Ready", description: "Redirecting to your lab session..." });
        navigate(`/labs/session/${lab.id}?vm_id=${data.vm_id}`);
      } else {
        provisioning.startProvisioning(lab.id, lab.name, data.vm_id);
        toast({ title: "VM Provisioning", description: "Your lab environment is starting up..." });
      }
    } catch (err) {
      resetIdempotency(`provision:${lab.id}`);
      const message = errorMessage(err) || "Failed to provision VM. Please try again.";
      setLaunchErrors((prev) => ({ ...prev, [lab.id]: message }));
      toast({ title: "Launch Failed", description: message, variant: "destructive" });
    } finally {
      setLaunchingId(null);
    }
  };

  const activeSessions = sessions.filter(s => s.status === "active").length;
  const completedSessions = sessions.filter(s => s.status === "completed").length;
  const totalTime = sessions.reduce((acc, s) => {
    if (s.ended_at && s.started_at) {
      return acc + (new Date(s.ended_at).getTime() - new Date(s.started_at).getTime()) / 60000;
    }
    return acc;
  }, 0);

  const cloudProviders = Array.from(new Set(cloudTemplates.map(t => t.provider)));
  const latestSession = sessions[0];

  const kpis = [
    {
      label: "Available Labs",
      value: labs.length,
      detail: "VM-based hands-on labs",
      icon: Monitor,
      to: "#available-labs",
    },
    {
      label: "Cloud Access",
      value: cloudTemplates.length,
      detail: `${cloudProviders.length} provider${cloudProviders.length !== 1 ? "s" : ""} ready`,
      icon: Cloud,
      to: "/cloud-access",
    },
    {
      label: "Active Sessions",
      value: activeSessions,
      detail: latestSession ? `Latest: ${latestSession.status}` : "No active lab yet",
      icon: Play,
      to: "#session-history",
    },
    {
      label: "Completed",
      value: completedSessions,
      detail: `${Math.round(totalTime)} min practised`,
      icon: CheckCircle2,
      to: "#session-history",
    },
  ];

  if (loading) {
    return (
      <DashboardLayout>
        <div className="flex items-center justify-center py-20">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="space-y-6 max-w-[1600px] mx-auto w-full">
        {/* Header */}
        <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-muted-foreground">Student</p>
            <h1 className="text-2xl font-semibold text-foreground">Learning Dashboard</h1>
            <p className="text-sm text-muted-foreground mt-1">
              Launch labs, open cloud access, and track your recent activity.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <a href="#available-labs">Browse Labs</a>
            </Button>
            <Button variant="outline" size="sm" onClick={() => setRequestOpen(true)}>
              Request Access
            </Button>
            <Button asChild size="sm">
              <Link to="/cloud-access">Cloud Access</Link>
            </Button>
          </div>
        </header>

        <RequestAccessDialog open={requestOpen} onOpenChange={setRequestOpen} />

        {/* KPI tiles */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          {kpis.map((kpi, i) => {
            const isHash = kpi.to.startsWith("#");
            const inner = (
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="flex h-7 w-7 items-center justify-center rounded-md bg-primary/10">
                      <kpi.icon className="h-3.5 w-3.5 text-primary" />
                    </span>
                    <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground truncate">{kpi.label}</p>
                  </div>
                  <p className="mt-2 text-2xl font-semibold font-mono text-foreground">{kpi.value}</p>
                  <p className="text-xs text-muted-foreground truncate">{kpi.detail}</p>
                </div>
                <ArrowRight className="h-4 w-4 text-muted-foreground shrink-0" />
              </div>
            );
            const className = "block rounded-xl border border-border bg-card p-4 transition-colors hover:border-primary/40 hover:bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
            return (
              <motion.div key={kpi.label} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}>
                {isHash ? (
                  <a href={kpi.to} className={className}>{inner}</a>
                ) : (
                  <Link to={kpi.to} className={className}>{inner}</Link>
                )}
              </motion.div>
            );
          })}
        </div>

        {/* Cloud Workspaces */}
        <WorkspacesSection />

        {/* Available Labs */}
        <section id="available-labs" className="scroll-mt-20">
          <div className="mb-3">
            <h2 className="text-lg font-semibold text-foreground">Available Labs</h2>
            <p className="text-xs text-muted-foreground">
              Only labs assigned to you by your instructor or platform admin appear here.
            </p>
          </div>
          {labs.length === 0 ? (
            <Card>
              <CardContent className="py-10 text-center space-y-1">
                <Monitor className="h-5 w-5 mx-auto text-muted-foreground" />
                <p className="text-sm text-foreground">No labs assigned yet</p>
                <p className="text-xs text-muted-foreground">
                  You have nothing to launch until an instructor or platform admin assigns a lab to your account.
                </p>
              </CardContent>
            </Card>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {labs.map((lab, i) => (
                <motion.div
                  key={lab.id}
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: i * 0.04 }}
                  className="rounded-xl border border-border bg-card p-5 space-y-4 hover:border-primary/30 transition-colors"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {lab.protocol.toUpperCase() === "RDP" ? <Monitor className="h-4 w-4 text-primary shrink-0" /> : <Terminal className="h-4 w-4 text-success shrink-0" />}
                      <h3 className="text-sm font-semibold text-foreground truncate">{lab.name}</h3>
                    </div>
                    <Badge variant="outline" className="text-[10px] uppercase shrink-0">{lab.provider}</Badge>
                  </div>
                  <p className="text-xs text-muted-foreground line-clamp-2">{lab.description || "No description provided."}</p>
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="rounded-lg bg-muted/50 p-2">
                      <p className="text-sm font-mono font-semibold text-foreground">{lab.duration}m</p>
                      <p className="text-[9px] text-muted-foreground uppercase">Duration</p>
                    </div>
                    <div className="rounded-lg bg-muted/50 p-2">
                      <p className="text-sm font-mono font-semibold text-foreground">{lab.protocol}</p>
                      <p className="text-[9px] text-muted-foreground uppercase">Protocol</p>
                    </div>
                    <div className="rounded-lg bg-muted/50 p-2">
                      <p className="text-sm font-mono font-semibold text-foreground">{estimateLabCost(lab.vm_size, lab.duration)}</p>
                      <p className="text-[9px] text-muted-foreground uppercase">Est. Cost</p>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Badge variant="outline" className="text-[10px] font-mono">{lab.vm_size}</Badge>
                    <Badge variant="outline" className="text-[10px]">{lab.region || "Default region"}</Badge>
                  </div>
                  {lab.provider === "aws" && <AwsNetworkPreflight labTemplateId={lab.id} />}
                  {bindingBlocks[lab.id] && (
                    <VmLabReadinessNotice
                      labTemplateId={lab.id}
                      payload={bindingBlocks[lab.id]!}
                      onRecheck={(ready, next) => setBindingBlocks((prev) => ({ ...prev, [lab.id]: ready ? null : next }))}
                    />
                  )}
                  {launchErrors[lab.id] && (
                    <ProvisioningErrorPanel
                      message={launchErrors[lab.id]}
                      payload={launchErrorPayloads[lab.id]}
                    />
                  )}
                  {provisioning.isProvisioning && provisioning.labId === lab.id && (
                    <ProvisioningProgress
                      startedAt={provisioning.startedAt!}
                      vmId={provisioning.vmId}
                      onCancel={provisioning.cancelProvisioning}
                      cancelling={provisioning.cancelling}
                    />
                  )}
                  <Button size="sm" className="w-full gap-2" disabled={launchingId === lab.id || Boolean(bindingBlocks[lab.id]) || (provisioning.isProvisioning && provisioning.labId === lab.id)} onClick={() => handleLaunchLab(lab)}>
                    {(launchingId === lab.id || (provisioning.isProvisioning && provisioning.labId === lab.id)) ? (
                      <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Provisioning...</>
                    ) : launchErrors[lab.id] ? (
                      <><AlertCircle className="h-3.5 w-3.5" /> Retry Launch</>
                    ) : (
                      <><Play className="h-3.5 w-3.5" /> Launch Lab</>
                    )}
                  </Button>
                </motion.div>
              ))}
            </div>
          )}
        </section>

        {/* Session History */}
        <section id="session-history" className="scroll-mt-20">
          <h2 className="text-lg font-semibold text-foreground mb-3 flex items-center gap-2">
            <History className="h-4 w-4" /> Session History
          </h2>

          {latestSession && (
            <Card className="mb-3">
              <CardContent className="p-4">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div>
                    <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Most recent session</p>
                    <div className="mt-1 flex items-center gap-2">
                      <Badge variant="outline" className={cn(
                        "text-[10px] capitalize",
                        latestSession.status === "active" ? "text-success border-success/30" :
                        latestSession.status === "completed" ? "text-primary border-primary/30" :
                        "text-muted-foreground",
                      )}>{latestSession.status}</Badge>
                      <span className="text-sm text-foreground">{latestSession.region}</span>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-8 gap-y-2">
                    <div>
                      <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Started</p>
                      <p className="text-sm font-mono text-foreground">{new Date(latestSession.started_at).toLocaleString()}</p>
                    </div>
                    <div>
                      <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Ended</p>
                      <p className="text-sm font-mono text-foreground">
                        {latestSession.ended_at ? new Date(latestSession.ended_at).toLocaleString() : "In progress"}
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Idle time</p>
                      <p className="text-sm font-mono text-foreground">{latestSession.idle_minutes ?? 0}m</p>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {sessions.length === 0 ? (
            <Card>
              <CardContent className="py-10 text-center space-y-1">
                <Clock className="h-5 w-5 mx-auto text-muted-foreground" />
                <p className="text-sm text-foreground">No sessions yet</p>
                <p className="text-xs text-muted-foreground">Your lab activity will appear here once you launch a lab.</p>
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardContent className="p-0">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/30">
                        <th className="text-left p-3 text-xs font-medium text-muted-foreground">Started</th>
                        <th className="text-left p-3 text-xs font-medium text-muted-foreground">Ended</th>
                        <th className="text-left p-3 text-xs font-medium text-muted-foreground">Region</th>
                        <th className="text-center p-3 text-xs font-medium text-muted-foreground">Idle</th>
                        <th className="text-center p-3 text-xs font-medium text-muted-foreground">Status</th>
                        <th className="text-center p-3 text-xs font-medium text-muted-foreground">Quality</th>
                        <th className="text-center p-3 text-xs font-medium text-muted-foreground">Duration</th>
                        <th className="text-center p-3 text-xs font-medium text-muted-foreground">Disconnects</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sessions.slice(0, 20).map(s => {
                        const duration = s.ended_at
                          ? Math.round((new Date(s.ended_at).getTime() - new Date(s.started_at).getTime()) / 60000)
                          : null;
                        return (
                          <tr key={s.id} className="border-b border-border/50 hover:bg-muted/20 transition-colors">
                            <td className="p-3 text-foreground font-mono text-xs">{new Date(s.started_at).toLocaleString()}</td>
                            <td className="p-3 text-muted-foreground font-mono text-xs">{s.ended_at ? new Date(s.ended_at).toLocaleString() : "—"}</td>
                            <td className="p-3 text-muted-foreground">{s.region}</td>
                            <td className="text-center p-3 font-mono text-foreground">{s.idle_minutes ?? 0}m</td>
                            <td className="text-center p-3">
                              <Badge variant="outline" className={cn(
                                "text-[10px]",
                                s.status === "active" ? "text-success border-success/30" :
                                s.status === "completed" ? "text-primary border-primary/30" :
                                "text-muted-foreground"
                              )}>
                                {s.status}
                              </Badge>
                            </td>
                            <td className="text-center p-3">
                              <span className={cn(
                                "text-xs font-medium",
                                s.connection_quality === "good" ? "text-success" :
                                s.connection_quality === "fair" ? "text-warning" : "text-destructive"
                              )}>
                                {s.connection_quality}
                              </span>
                            </td>
                            <td className="text-center p-3 font-mono text-foreground">{duration !== null ? `${duration}m` : "—"}</td>
                            <td className="text-center p-3">
                              {s.disconnects > 0 ? (
                                <span className="text-destructive font-mono">{s.disconnects}</span>
                              ) : (
                                <span className="text-muted-foreground">0</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          )}
        </section>
      </div>

      {/* Floating AI Chat */}
      <AiChatPanel
        context={{
          available_labs: labs.map(l => ({ name: l.name, protocol: l.protocol, duration: l.duration, vm_size: l.vm_size, region: l.region })),
          session_history: sessions.slice(0, 10).map(s => ({ status: s.status, region: s.region, started_at: s.started_at, connection_quality: s.connection_quality, disconnects: s.disconnects })),
          completed_sessions: completedSessions,
          active_sessions: activeSessions,
          total_time_minutes: Math.round(totalTime),
        }}
      />
    </DashboardLayout>
  );
}
