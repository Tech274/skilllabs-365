import { useEffect, useState, useCallback } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { Activity, Loader2, MoonStar, PlugZap, PowerOff } from "lucide-react";

export type SessionHealth = "connected" | "reconnecting" | "idle" | "ended" | "none";

export interface SessionHealthSnapshot {
  health: SessionHealth;
  sessionId: string | null;
  status: string | null;
  idleMinutes: number;
  reconnects: number;
  disconnects: number;
  disconnectReason: string | null;
  lastActivityAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

const EMPTY: SessionHealthSnapshot = {
  health: "none",
  sessionId: null,
  status: null,
  idleMinutes: 0,
  reconnects: 0,
  disconnects: 0,
  disconnectReason: null,
  lastActivityAt: null,
  startedAt: null,
  endedAt: null,
};

const IDLE_THRESHOLD_MINUTES = 5;

interface SessionRow {
  id: string;
  status: string;
  idle_minutes: number | null;
  reconnects: number | null;
  disconnects: number | null;
  disconnect_reason: string | null;
  last_activity_at: string | null;
  started_at: string | null;
  ended_at: string | null;
}

function deriveHealth(row: SessionRow): SessionHealth {
  const status = (row.status ?? "").toLowerCase();
  if (row.ended_at || ["ended", "terminated", "expired", "closed"].includes(status)) return "ended";
  if (["reconnecting", "connecting", "disconnected"].includes(status)) return "reconnecting";

  const last = row.last_activity_at ? new Date(row.last_activity_at).getTime() : null;
  const idleMinutes = last ? Math.floor((Date.now() - last) / 60000) : (row.idle_minutes ?? 0);
  if (idleMinutes >= IDLE_THRESHOLD_MINUTES) return "idle";
  return "connected";
}

function toSnapshot(row: SessionRow | null): SessionHealthSnapshot {
  if (!row) return EMPTY;
  const last = row.last_activity_at ? new Date(row.last_activity_at).getTime() : null;
  return {
    health: deriveHealth(row),
    sessionId: row.id,
    status: row.status,
    idleMinutes: last ? Math.max(0, Math.floor((Date.now() - last) / 60000)) : (row.idle_minutes ?? 0),
    reconnects: row.reconnects ?? 0,
    disconnects: row.disconnects ?? 0,
    disconnectReason: row.disconnect_reason,
    lastActivityAt: row.last_activity_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

const SELECT = "id, status, idle_minutes, reconnects, disconnects, disconnect_reason, last_activity_at, started_at, ended_at";

/**
 * Live health of the most recent Guacamole session for a VM.
 * Combines a realtime subscription with a 20s tick so idle time keeps advancing.
 */
export function useSessionHealth(vmId?: string | null): SessionHealthSnapshot & { refresh: () => void } {
  const [row, setRow] = useState<SessionRow | null>(null);
  const [, setTick] = useState(0);

  const load = useCallback(async () => {
    if (!vmId) { setRow(null); return; }
    const { data } = await supabase
      .from("sessions")
      .select(SELECT)
      .eq("vm_id", vmId)
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    setRow((data as SessionRow) ?? null);
  }, [vmId]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!vmId) return;
    const channel = supabase
      .channel(`session-health-${vmId}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "sessions", filter: `vm_id=eq.${vmId}` },
        (payload) => {
          const next = payload.new as SessionRow | undefined;
          if (next?.id) setRow((prev) => (!prev || prev.id === next.id ? next : prev));
        },
      )
      .subscribe();
    const interval = setInterval(() => setTick((t) => t + 1), 20000);
    return () => { supabase.removeChannel(channel); clearInterval(interval); };
  }, [vmId]);

  return { ...toSnapshot(row), refresh: load };
}

const HEALTH_META: Record<Exclude<SessionHealth, "none">, { label: string; icon: typeof Activity; className: string }> = {
  connected: { label: "Connected", icon: PlugZap, className: "bg-success/10 text-success border-success/30" },
  reconnecting: { label: "Reconnecting", icon: Loader2, className: "bg-warning/10 text-warning border-warning/30" },
  idle: { label: "Idle", icon: MoonStar, className: "bg-warning/10 text-warning border-warning/30" },
  ended: { label: "Ended", icon: PowerOff, className: "bg-muted text-muted-foreground border-border" },
};

interface BadgeProps {
  snapshot: SessionHealthSnapshot;
  className?: string;
  /** Render nothing when there is no session for this VM. */
  hideWhenNone?: boolean;
}

export function SessionHealthBadge({ snapshot, className, hideWhenNone = true }: BadgeProps) {
  if (snapshot.health === "none") {
    if (hideWhenNone) return null;
    return (
      <Badge variant="outline" className={cn("gap-1 text-[10px] text-muted-foreground", className)}>
        <Activity className="h-3 w-3" /> No session
      </Badge>
    );
  }

  const meta = HEALTH_META[snapshot.health];
  const Icon = meta.icon;
  const detail = [
    snapshot.health === "idle" ? `Idle for ${snapshot.idleMinutes}m` : null,
    snapshot.health === "ended" && snapshot.disconnectReason ? `Reason: ${snapshot.disconnectReason}` : null,
    snapshot.reconnects ? `${snapshot.reconnects} reconnect${snapshot.reconnects > 1 ? "s" : ""}` : null,
    snapshot.disconnects ? `${snapshot.disconnects} disconnect${snapshot.disconnects > 1 ? "s" : ""}` : null,
    snapshot.lastActivityAt ? `Last activity ${new Date(snapshot.lastActivityAt).toLocaleTimeString()}` : null,
  ].filter(Boolean).join(" · ");

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant="outline" className={cn("gap-1 text-[10px]", meta.className, className)}>
          <Icon className={cn("h-3 w-3", snapshot.health === "reconnecting" && "animate-spin")} />
          {meta.label}
        </Badge>
      </TooltipTrigger>
      <TooltipContent className="max-w-[260px]">
        {detail || "Live session health"}
      </TooltipContent>
    </Tooltip>
  );
}

/** Convenience wrapper for table rows where only the VM id is known. */
export function VmSessionHealthBadge({ vmId, className }: { vmId: string; className?: string }) {
  const snapshot = useSessionHealth(vmId);
  return <SessionHealthBadge snapshot={snapshot} className={className} />;
}
