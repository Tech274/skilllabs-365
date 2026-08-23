import { DashboardLayout } from "@/components/DashboardLayout";
import { errorMessage } from "@/lib/edge-error";
import { StatusBadge } from "@/components/StatusBadge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useState, useEffect, useCallback } from "react";
import { Search, RotateCcw, StopCircle, Trash2, ExternalLink, Loader2, CheckSquare, Square, X, Server, PlugZap, Play, CheckCircle2, Clock } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import type { VMStatus } from "@/lib/types";
import { motion, AnimatePresence } from "framer-motion";
import { supabase } from "@/integrations/supabase/client";
import { readFunctionError } from "@/lib/function-error";
import { toast } from "@/hooks/use-toast";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { VmSessionHealthBadge } from "@/components/SessionHealthBadge";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

interface VMRow {
  id: string;
  user_id: string | null;
  region: string;
  private_ip: string | null;
  public_ip: string | null;
  provider: string | null;
  vm_size: string;
  status: string;
  idle_minutes: number;
  azure_vm_id: string | null;
  lab_template_id: string | null;
  created_at: string;
  updated_at?: string | null;
  expires_at: string | null;
  hourly_rate: number | null;
  cost_currency: string | null;
  resource_tags: Record<string, string> | null;
  userName?: string;
  labName?: string;
}

const BILLING_STATES = new Set(["running", "idle", "provisioning", "starting"]);

/** Safety limits so a bulk Start can't accidentally trigger a large cost spike. */
const MAX_CONCURRENT_STARTS = 3;
const MAX_BULK_START = 10;

const STARTABLE_STATES = new Set(["stopped", "deallocated", "expired"]);

type StartPhase = "queued" | "starting" | "running" | "failed";

interface StartProgress {
  vmId: string;
  label: string;
  provider: string;
  region: string;
  phase: StartPhase;
  message?: string;
  startedAt: number;
}

/** Per-session cost snapshot: hourly rate × uptime, frozen once the VM stops. */
function formatCost(vm: VMRow): string {
  const rate = Number(vm.hourly_rate ?? 0);
  if (!rate) return "—";
  const start = new Date(vm.created_at).getTime();
  const end = BILLING_STATES.has(vm.status)
    ? Date.now()
    : new Date(vm.updated_at ?? vm.created_at).getTime();
  const hours = Math.max(0, (end - start) / 3_600_000);
  return `${vm.cost_currency ?? "USD"} ${(rate * hours).toFixed(2)}`;
}

function tagSummary(vm: VMRow): string {
  const tags = vm.resource_tags ?? {};
  return Object.entries(tags).slice(0, 4).map(([k, v]) => `${k}=${v}`).join(", ");
}


/** The address Guacamole would dial: AWS needs a public IP, Azure uses the private one. */
function reachableAddress(vm: VMRow): string | null {
  return (vm.provider ?? "azure") === "aws" ? vm.public_ip : (vm.private_ip || vm.public_ip);
}

/** A VM is connectable only once it reports running/idle AND its address is captured. */
function isAddressReady(vm: VMRow): boolean {
  return !!reachableAddress(vm);
}

function canConnect(vm: VMRow): boolean {
  return !!vm.lab_template_id && ["running", "idle"].includes(vm.status) && isAddressReady(vm);
}

/** Human-readable reason why the Connect action is unavailable for a VM. */
function connectBlockedReason(vm: VMRow): string {
  if (!vm.lab_template_id) return "No lab template is linked to this VM, so there is no session to open.";
  switch (vm.status) {
    case "provisioning":
    case "starting":
      return "VM is still starting up — Connect becomes available once it reports running and its address is captured.";
    case "stopped":
    case "deallocated":
      return "VM is stopped/deallocated. Start it again before connecting.";
    case "expired":
      return "This lab has expired — its session can no longer be opened.";
    case "terminated":
      return "VM has been terminated and cannot be connected to.";
    case "failed":
      return "VM provisioning failed — check the provisioning timeline for the error.";
    default:
      if (["running", "idle"].includes(vm.status) && !isAddressReady(vm)) {
        return (vm.provider ?? "azure") === "aws"
          ? "Waiting for the public IP — an EC2 instance gets a new address after each start. Connect unlocks as soon as it is captured."
          : "Waiting for the VM's private IP to be captured. Connect unlocks as soon as it is available.";
      }
      return `VM must be running or idle to connect (currently ${vm.status}).`;
  }
}


export default function VirtualMachines() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilterState] = useState<string>(searchParams.get('status') ?? 'all');

  const setStatusFilter = (value: string) => {
    setStatusFilterState(value);
    const next = new URLSearchParams(searchParams);
    if (value === 'all') next.delete('status');
    else next.set('status', value);
    setSearchParams(next, { replace: true });
  };

  const [vms, setVms] = useState<VMRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkLoading, setBulkLoading] = useState(false);
  const [showBulkDeleteConfirm, setShowBulkDeleteConfirm] = useState(false);
  const [showBulkStartConfirm, setShowBulkStartConfirm] = useState(false);
  const [bulkStarting, setBulkStarting] = useState(false);
  const [startProgress, setStartProgress] = useState<Record<string, StartProgress>>({});

  const fetchVMs = useCallback(async () => {
    setLoading(true);
    const { data: vmData, error } = await supabase
      .from("virtual_machines")
      .select("*, lab_templates(name), profiles!virtual_machines_user_id_fkey(display_name)")
      .order("created_at", { ascending: false });

    if (error) {
      const { data: fallbackData } = await supabase
        .from("virtual_machines")
        .select("*")
        .order("created_at", { ascending: false });

      if (fallbackData) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generated PostgREST/Json types don't model this shape; value is validated at use site
        setVms(fallbackData.map((vm: any) => ({ ...vm, userName: "—", labName: "—" })));
      }
    } else if (vmData) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generated PostgREST/Json types don't model this shape; value is validated at use site
      setVms(vmData.map((vm: any) => ({
        ...vm,
        userName: vm.profiles?.display_name || "—",
        labName: vm.lab_templates?.name || "—",
      })));
    }
    setLoading(false);
  }, []);

  const handleStopVM = async (vmId: string) => {
    setActionLoading(vmId);
    try {
      const { data, error } = await supabase.functions.invoke("cleanup-idle-labs", {
        body: { action: "stop-vm", vm_id: vmId },
      });
      if (error || data?.error) throw new Error(await readFunctionError(error, data));
      toast({ title: "VM Stopped", description: `VM ${vmId.slice(0, 8)}… is being deallocated.` });
    } catch (err) {
      toast({ title: "Failed to stop VM", description: errorMessage(err), variant: "destructive" });
    } finally {
      setActionLoading(null);
    }
  };

  /** Start one VM and report the outcome into the live progress panel. */
  const startOne = useCallback(async (vm: VMRow) => {
    setStartProgress((prev) => ({
      ...prev,
      [vm.id]: { ...prev[vm.id], phase: "starting", message: undefined },
    }));
    try {
      const { data, error } = await supabase.functions.invoke("cleanup-idle-labs", {
        body: { action: "start-vm", vm_id: vm.id },
      });
      if (error || data?.error) throw new Error(await readFunctionError(error, data));
      const running = data?.status === "running";
      setStartProgress((prev) => ({
        ...prev,
        [vm.id]: {
          ...prev[vm.id],
          phase: running ? "running" : "starting",
          message: running ? `Ready at ${data?.public_ip ?? "assigned address"}` : "Power-on requested",
        },
      }));
      return true;
    } catch (err) {
      setStartProgress((prev) => ({
        ...prev,
        [vm.id]: { ...prev[vm.id], phase: "failed", message: err?.message ?? "Start failed" },
      }));
      return false;
    }
  }, []);

  const handleStartVM = async (vmId: string) => {
    const vm = vms.find((v) => v.id === vmId);
    if (!vm) return;
    setActionLoading(vmId);
    setStartProgress((prev) => ({
      ...prev,
      [vm.id]: {
        vmId: vm.id,
        label: vm.labName || vm.id.slice(0, 8),
        provider: vm.provider ?? "azure",
        region: vm.region,
        phase: "queued",
        startedAt: Date.now(),
      },
    }));
    const ok = await startOne(vm);
    toast(
      ok
        ? {
            title: "VM Starting",
            description: vm.lab_template_id
              ? `VM ${vmId.slice(0, 8)}… is powering on. Use “Connect when ready” to auto-retry the session until it comes up.`
              : `VM ${vmId.slice(0, 8)}… is powering on.`,
          }
        : { title: "Failed to start VM", description: "See the start progress panel for details.", variant: "destructive" },
    );

    setActionLoading(null);
    fetchVMs();
  };

  /** Bulk start with a hard cap on how many power-ons run at once. */
  const runBulkStart = useCallback(async (targets: VMRow[]) => {
    setShowBulkStartConfirm(false);
    if (!targets.length) return;
    setBulkStarting(true);
    setStartProgress((prev) => {
      const next = { ...prev };
      for (const vm of targets) {
        next[vm.id] = {
          vmId: vm.id,
          label: vm.labName || vm.id.slice(0, 8),
          provider: vm.provider ?? "azure",
          region: vm.region,
          phase: "queued",
          startedAt: Date.now(),
        };
      }
      return next;
    });

    const queue = [...targets];
    let ok = 0;
    const worker = async () => {
      while (queue.length) {
        const vm = queue.shift();
        if (!vm) break;
        if (await startOne(vm)) ok++;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(MAX_CONCURRENT_STARTS, targets.length) }, worker),
    );

    toast({
      title: "Bulk Start Complete",
      description: `${ok} of ${targets.length} labs accepted the power-on request.`,
      variant: ok === targets.length ? undefined : "destructive",
    });
    setSelectedIds(new Set());
    setBulkStarting(false);
    fetchVMs();
  }, [startOne, fetchVMs]);

  const handleDeleteVM = async (vmId: string) => {
    setActionLoading(vmId);
    try {
      const { data, error } = await supabase.functions.invoke("cleanup-idle-labs", {
        body: { action: "delete-vm", vm_id: vmId },
      });
      if (error || data?.error) throw new Error(await readFunctionError(error, data));
      toast({ title: "VM Deleted", description: `VM ${vmId.slice(0, 8)}… has been terminated.`, variant: "destructive" });
    } catch (err) {
      toast({ title: "Failed to delete VM", description: errorMessage(err), variant: "destructive" });
    } finally {
      setActionLoading(null);
    }
  };

  // Bulk actions
  const handleBulkStop = async () => {
    setBulkLoading(true);
    const ids = Array.from(selectedIds);
    let stopped = 0;
    for (const vmId of ids) {
      try {
        const { data, error } = await supabase.functions.invoke("cleanup-idle-labs", {
          body: { action: "stop-vm", vm_id: vmId },
        });
        if (!error && !data?.error) stopped++;
      } catch { /* continue */ }
    }
    toast({ title: "Bulk Stop Complete", description: `${stopped} of ${ids.length} VMs deallocated.` });
    setSelectedIds(new Set());
    setBulkLoading(false);
  };

  const handleBulkDelete = async () => {
    setBulkLoading(true);
    setShowBulkDeleteConfirm(false);
    const ids = Array.from(selectedIds);
    let deleted = 0;
    for (const vmId of ids) {
      try {
        const { data, error } = await supabase.functions.invoke("cleanup-idle-labs", {
          body: { action: "delete-vm", vm_id: vmId },
        });
        if (!error && !data?.error) deleted++;
      } catch { /* continue */ }
    }
    toast({ title: "Bulk Delete Complete", description: `${deleted} of ${ids.length} VMs terminated.`, variant: "destructive" });
    setSelectedIds(new Set());
    setBulkLoading(false);
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === filtered.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filtered.map((vm) => vm.id)));
    }
  };

  useEffect(() => {
    fetchVMs();

    const channel = supabase
      .channel("vm-status-changes")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "virtual_machines" },
        (payload) => {
          if (payload.eventType === "UPDATE") {
            setVms((prev) =>
              prev.map((vm) =>
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generated PostgREST/Json types don't model this shape; value is validated at use site
                vm.id === (payload.new as any).id
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generated PostgREST/Json types don't model this shape; value is validated at use site
                  ? { ...vm, ...(payload.new as any) }
                  : vm
              )
            );
          } else if (payload.eventType === "INSERT") {
            fetchVMs();
          } else if (payload.eventType === "DELETE") {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generated PostgREST/Json types don't model this shape; value is validated at use site
            setVms((prev) => prev.filter((vm) => vm.id !== (payload.old as any).id));
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [fetchVMs]);

  // Reconcile the live progress panel with the actual VM lifecycle state.
  useEffect(() => {
    setStartProgress((prev) => {
      if (!Object.keys(prev).length) return prev;
      let changed = false;
      const next = { ...prev };
      for (const vm of vms) {
        const entry = next[vm.id];
        if (!entry || entry.phase === "failed") continue;
        if (["running", "idle"].includes(vm.status) && entry.phase !== "running") {
          next[vm.id] = { ...entry, phase: "running", message: vm.public_ip ?? vm.private_ip ?? "Ready" };
          changed = true;
        } else if (["failed", "terminated"].includes(vm.status)) {
          next[vm.id] = { ...entry, phase: "failed", message: `VM entered ${vm.status} state` };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [vms]);

  // Keep refreshing while power-ons are still in flight.
  useEffect(() => {
    const pending = Object.values(startProgress).some((p) => p.phase === "queued" || p.phase === "starting");
    if (!pending) return;
    const id = setInterval(fetchVMs, 8000);
    return () => clearInterval(id);
  }, [startProgress, fetchVMs]);

  const filtered = vms.filter(vm => {
    const matchSearch =
      vm.id.toLowerCase().includes(search.toLowerCase()) ||
      (vm.userName || "").toLowerCase().includes(search.toLowerCase()) ||
      (vm.labName || "").toLowerCase().includes(search.toLowerCase());
    const matchStatus = statusFilter === 'all' || vm.status === statusFilter;
    return matchSearch && matchStatus;
  });

  const allStatuses: VMStatus[] = ['running', 'idle', 'provisioning', 'starting', 'expired', 'stopped', 'deallocated', 'terminated', 'failed'];
  const isActiveStatus = (s: string) => ['running', 'idle', 'provisioning', 'starting'].includes(s);
  const hasSelection = selectedIds.size > 0;
  const selectedVms = filtered.filter((vm) => selectedIds.has(vm.id));
  const startableSelected = selectedVms.filter((vm) => STARTABLE_STATES.has(vm.status));
  const startBatch = startableSelected.slice(0, MAX_BULK_START);
  const startProgressList = Object.values(startProgress).sort((a, b) => a.startedAt - b.startedAt);
  const startsInFlight = startProgressList.some((p) => p.phase === "queued" || p.phase === "starting");
  const estimatedHourly = startBatch.reduce((sum, vm) => sum + Number(vm.hourly_rate ?? 0), 0);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-semibold text-foreground">Virtual Machines</h1>
            <p className="text-sm text-muted-foreground mt-1">
              {vms.length} total VMs across all regions
              <span className="ml-2 inline-flex items-center gap-1 text-success text-[10px] font-medium">
                <span className="h-1.5 w-1.5 rounded-full bg-success animate-pulse" />
                Live
              </span>
            </p>
          </div>
          <Button variant="outline" size="sm" className="gap-2" onClick={fetchVMs}>
            <RotateCcw className="h-3.5 w-3.5" /> Refresh
          </Button>
        </div>

        <div className="flex gap-3">
          <div className="relative flex-1 max-w-sm">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input placeholder="Search VMs..." value={search} onChange={e => setSearch(e.target.value)} className="pl-9 bg-card" />
          </div>
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="w-44 bg-card">
              <SelectValue placeholder="Status" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Status</SelectItem>
              {allStatuses.map((s) => (
                <SelectItem key={s} value={s} className="capitalize">{s.charAt(0).toUpperCase() + s.slice(1)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {/* Bulk Actions Toolbar */}
        <AnimatePresence>
          {hasSelection && (
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              className="flex items-center gap-3 rounded-lg border border-primary/30 bg-primary/5 px-4 py-2.5"
            >
              <CheckSquare className="h-4 w-4 text-primary" />
              <span className="text-sm font-medium text-foreground">
                {selectedIds.size} VM{selectedIds.size > 1 ? "s" : ""} selected
              </span>
              <div className="flex-1" />
              <AlertDialog open={showBulkStartConfirm} onOpenChange={setShowBulkStartConfirm}>
                <AlertDialogTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    className="gap-1.5 text-success border-success/30 hover:bg-success/10"
                    disabled={bulkLoading || bulkStarting || startableSelected.length === 0}
                  >
                    {bulkStarting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                    Start {startableSelected.length > 0 ? startableSelected.length : ""} Stopped
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Start {startBatch.length} lab{startBatch.length > 1 ? "s" : ""}?</AlertDialogTitle>
                    <AlertDialogDescription asChild>
                      <div className="space-y-2 text-sm">
                        <p>
                          Powering these labs back on resumes cloud billing immediately. At most{" "}
                          <span className="font-medium text-foreground">{MAX_CONCURRENT_STARTS}</span> start at a time,
                          and a single click is capped at{" "}
                          <span className="font-medium text-foreground">{MAX_BULK_START}</span> labs.
                        </p>
                        {startableSelected.length > MAX_BULK_START && (
                          <p className="text-warning">
                            {startableSelected.length} stopped labs are selected — only the first {MAX_BULK_START} will start.
                          </p>
                        )}
                        {estimatedHourly > 0 && (
                          <p>
                            Estimated combined run rate:{" "}
                            <span className="font-mono text-foreground">USD {estimatedHourly.toFixed(3)}/hr</span>
                          </p>
                        )}
                        <ul className="max-h-40 overflow-y-auto rounded border border-border bg-muted/30 p-2 text-xs font-mono">
                          {startBatch.map((vm) => (
                            <li key={vm.id} className="flex justify-between gap-3">
                              <span>{vm.labName || vm.id.slice(0, 8)}</span>
                              <span className="text-muted-foreground">{(vm.provider ?? "azure").toUpperCase()} · {vm.region}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction onClick={() => runBulkStart(startBatch)}>
                      Start {startBatch.length} lab{startBatch.length > 1 ? "s" : ""}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5 text-warning border-warning/30 hover:bg-warning/10"
                disabled={bulkLoading}
                onClick={handleBulkStop}
              >
                {bulkLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <StopCircle className="h-3.5 w-3.5" />}
                Stop All
              </Button>
              <AlertDialog open={showBulkDeleteConfirm} onOpenChange={setShowBulkDeleteConfirm}>
                <AlertDialogTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    className="gap-1.5 text-destructive border-destructive/30 hover:bg-destructive/10"
                    disabled={bulkLoading}
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Delete All
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Delete {selectedIds.size} Virtual Machines</AlertDialogTitle>
                    <AlertDialogDescription>
                      This will permanently terminate {selectedIds.size} VM{selectedIds.size > 1 ? "s" : ""} and delete their Azure resources. This action cannot be undone.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      onClick={handleBulkDelete}
                      className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                    >
                      Delete {selectedIds.size} VMs
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
              <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setSelectedIds(new Set())}>
                <X className="h-3.5 w-3.5" />
              </Button>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Live start progress */}
        <AnimatePresence>
          {startProgressList.length > 0 && (
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              className="rounded-xl border border-border bg-card p-4 space-y-3"
            >
              <div className="flex items-center gap-2">
                <Play className="h-4 w-4 text-success" />
                <p className="text-sm font-medium text-foreground">Start progress</p>
                {startsInFlight && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
                <div className="flex-1" />
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={startsInFlight}
                  onClick={() => setStartProgress({})}
                >
                  Clear
                </Button>
              </div>
              <div className="space-y-1.5">
                {startProgressList.map((p) => (
                  <div key={p.vmId} className="flex items-center gap-3 rounded border border-border/60 px-3 py-2 text-xs">
                    <span className="font-medium text-foreground truncate max-w-[180px]">{p.label}</span>
                    <span className="font-mono text-muted-foreground">{p.provider.toUpperCase()} · {p.region}</span>
                    <div className="flex-1" />
                    {p.message && <span className="text-muted-foreground truncate max-w-[280px]">{p.message}</span>}
                    <span
                      className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium capitalize ${
                        p.phase === "running"
                          ? "bg-success/10 text-success"
                          : p.phase === "failed"
                          ? "bg-destructive/10 text-destructive"
                          : p.phase === "starting"
                          ? "bg-primary/10 text-primary"
                          : "bg-muted text-muted-foreground"
                      }`}
                    >
                      {(p.phase === "queued" || p.phase === "starting") && <Loader2 className="h-3 w-3 animate-spin" />}
                      {p.phase}
                    </span>
                  </div>
                ))}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="rounded-xl border border-border bg-card overflow-hidden">
          {loading ? (
            <div className="p-12 flex items-center justify-center gap-2 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading VMs...
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left">
                    <th className="px-3 py-3 w-10">
                      <Checkbox
                        checked={filtered.length > 0 && selectedIds.size === filtered.length}
                        onCheckedChange={toggleSelectAll}
                        aria-label="Select all"
                      />
                    </th>
                    {['VM ID', 'User', 'Lab', 'Region', 'Address', 'Size', 'Cost', 'Status', 'Idle', 'Actions'].map(h => (
                      <th key={h} className="px-5 py-3 text-xs font-medium text-muted-foreground uppercase tracking-wider">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(vm => (
                    <tr key={vm.id} className={`border-b border-border/50 hover:bg-muted/30 transition-colors ${selectedIds.has(vm.id) ? "bg-primary/5" : ""}`}>
                      <td className="px-3 py-3">
                        <Checkbox
                          checked={selectedIds.has(vm.id)}
                          onCheckedChange={() => toggleSelect(vm.id)}
                          aria-label={`Select VM ${vm.id.slice(0, 8)}`}
                        />
                      </td>
                      <td className="px-5 py-3 font-mono text-xs text-primary">
                        <Link to={`/vms/${vm.id}`} className="hover:underline flex items-center gap-1">
                          {vm.id.slice(0, 8)}…
                          <ExternalLink className="h-3 w-3" />
                        </Link>
                      </td>
                      <td className="px-5 py-3 text-foreground">{vm.userName}</td>
                      <td className="px-5 py-3 text-muted-foreground">{vm.labName}</td>
                      <td className="px-5 py-3 text-muted-foreground">{vm.region}</td>
                      <td className="px-5 py-3 font-mono text-xs text-muted-foreground">
                        <div className="flex flex-col gap-1">
                          <span>{reachableAddress(vm) || vm.public_ip || vm.private_ip || "—"}</span>
                          {vm.public_ip && vm.private_ip && <span className="text-[10px] opacity-70">{vm.private_ip} internal</span>}
                          <Tooltip>
                            <TooltipTrigger asChild>
                              {isAddressReady(vm) ? (
                                <span className="inline-flex w-fit cursor-help items-center gap-1 rounded-full border border-success/30 bg-success/10 px-1.5 py-0.5 text-[10px] font-sans font-medium text-success">
                                  <CheckCircle2 className="h-3 w-3" />
                                  {(vm.provider ?? "azure") === "aws" ? "Public IP ready" : "Address ready"}
                                </span>
                              ) : (
                                <span className="inline-flex w-fit cursor-help items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-1.5 py-0.5 text-[10px] font-sans font-medium text-warning">
                                  <Clock className="h-3 w-3" />
                                  {(vm.provider ?? "azure") === "aws" ? "Awaiting public IP" : "Awaiting address"}
                                </span>
                              )}
                            </TooltipTrigger>
                            <TooltipContent className="max-w-[240px] text-xs">
                              {isAddressReady(vm)
                                ? `Guacamole will dial ${reachableAddress(vm)}.`
                                : (vm.provider ?? "azure") === "aws"
                                  ? "EC2 assigns a new public IP on every start — Connect stays disabled until it is captured."
                                  : "No reachable IP recorded for this VM yet."}
                            </TooltipContent>
                          </Tooltip>
                        </div>
                      </td>

                      <td className="px-5 py-3 font-mono text-xs text-muted-foreground">
                        <div className="flex flex-col">
                          <span>{vm.vm_size}</span>
                          <span className="text-[10px] uppercase opacity-70">{vm.provider ?? "azure"}</span>
                        </div>
                      </td>
                      <td className="px-5 py-3 font-mono text-xs text-muted-foreground">
                        {vm.hourly_rate ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="cursor-help">{formatCost(vm)}</span>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-xs text-xs">
                              {`${vm.cost_currency ?? "USD"} ${Number(vm.hourly_rate).toFixed(4)}/hr · ${tagSummary(vm) || "no tags"}`}
                            </TooltipContent>
                          </Tooltip>
                        ) : "—"}
                      </td>

                      <td className="px-5 py-3">
                        <div className="flex flex-col items-start gap-1">
                          <StatusBadge status={vm.status as VMStatus} />
                          <VmSessionHealthBadge vmId={vm.id} />
                        </div>
                      </td>
                      <td className="px-5 py-3 font-mono text-xs text-muted-foreground">{vm.idle_minutes > 0 ? `${vm.idle_minutes}m` : '—'}</td>
                      <td className="px-5 py-3">
                        <div className="flex gap-1">
                          {canConnect(vm) ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Link
                                  to={`/labs/session/${vm.lab_template_id}?vm_id=${vm.id}`}
                                  className="inline-flex items-center gap-1 rounded border border-primary/30 bg-primary/10 px-2 py-1 text-[11px] font-medium text-primary hover:bg-primary/20 transition-colors"
                                >
                                  <PlugZap className="h-3.5 w-3.5" /> Connect
                                </Link>
                              </TooltipTrigger>
                              <TooltipContent>Open the Guacamole session for this VM</TooltipContent>
                            </Tooltip>
                          ) : vm.lab_template_id && ['provisioning', 'starting', 'running', 'idle'].includes(vm.status) ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Link
                                  to={`/labs/session/${vm.lab_template_id}?vm_id=${vm.id}&await_ready=1`}
                                  className="inline-flex items-center gap-1 rounded border border-warning/30 bg-warning/10 px-2 py-1 text-[11px] font-medium text-warning hover:bg-warning/20 transition-colors"
                                >
                                  <Clock className="h-3.5 w-3.5" /> Connect when ready
                                </Link>
                              </TooltipTrigger>
                              <TooltipContent className="max-w-[240px]">
                                {`${connectBlockedReason(vm)} Opening this keeps retrying automatically until the session comes up.`}
                              </TooltipContent>
                            </Tooltip>
                          ) : (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span
                                  aria-disabled="true"
                                  className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px] text-muted-foreground/60 cursor-not-allowed"
                                >
                                  <PlugZap className="h-3.5 w-3.5" /> Connect
                                </span>
                              </TooltipTrigger>
                              <TooltipContent className="max-w-[240px]">
                                {connectBlockedReason(vm)}
                              </TooltipContent>
                            </Tooltip>
                          )}

                          {['stopped', 'deallocated', 'expired'].includes(vm.status) && (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <button
                                  className="inline-flex items-center gap-1 rounded border border-success/30 bg-success/10 px-2 py-1 text-[11px] font-medium text-success hover:bg-success/20 transition-colors disabled:opacity-40"
                                  disabled={actionLoading === vm.id}
                                  onClick={() => handleStartVM(vm.id)}
                                >
                                  {actionLoading === vm.id
                                    ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    : <Play className="h-3.5 w-3.5" />} Start
                                </button>
                              </TooltipTrigger>
                              <TooltipContent>Power this VM back on</TooltipContent>
                            </Tooltip>
                          )}
                          <button
                            className="p-1.5 rounded hover:bg-warning/10 text-warning transition-colors disabled:opacity-40"
                            title="Stop"
                            disabled={!isActiveStatus(vm.status) || actionLoading === vm.id}
                            onClick={() => handleStopVM(vm.id)}
                          >
                            {actionLoading === vm.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <StopCircle className="h-3.5 w-3.5" />}
                          </button>
                          <AlertDialog>
                            <AlertDialogTrigger asChild>
                              <button
                                className="p-1.5 rounded hover:bg-destructive/10 text-destructive transition-colors disabled:opacity-40"
                                title="Delete"
                                disabled={actionLoading === vm.id}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>Delete Virtual Machine</AlertDialogTitle>
                                <AlertDialogDescription>
                                  This will permanently terminate VM <span className="font-mono">{vm.id.slice(0, 8)}…</span> and delete its Azure resources. This action cannot be undone.
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel>Cancel</AlertDialogCancel>
                                <AlertDialogAction
                                  onClick={() => handleDeleteVM(vm.id)}
                                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                                >
                                  Delete VM
                                </AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {!loading && vms.length === 0 && (
            <div className="p-16 flex flex-col items-center justify-center text-center">
              <Server className="h-10 w-10 text-muted-foreground/40 mb-3" />
              <p className="text-sm font-medium text-foreground">No Virtual Machines</p>
              <p className="text-xs text-muted-foreground mt-1 max-w-sm">No VMs have been provisioned yet. Launch a lab from the Student Dashboard to see VMs appear here in real-time.</p>
            </div>
          )}
          {!loading && vms.length > 0 && filtered.length === 0 && (
            <div className="p-12 text-center text-muted-foreground text-sm">No VMs match your filters.</div>
          )}
        </motion.div>
      </div>
    </DashboardLayout>
  );
}
