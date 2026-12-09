import {
  Keyboard,
  MousePointerClick,
  RefreshCw,
  AlertTriangle,
  Bug,
  Copy,
  PlugZap,
  Activity,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

export type CaptureMode = "click" | "capture";

export interface FocusEvent {
  id: string;
  at: number;
  label: string;
  detail?: string | null;
}

/** A single key press observed by the parent page while the terminal is open. */
export interface KeyTraceEntry {
  id: string;
  at: number;
  key: string;
  code: string;
  modifiers: string[];
  /** True when the remote display owned focus, i.e. the key reached the VM. */
  captured: boolean;
}

/** A provisioning/connection phase transition (provisioning → running → ready). */
export interface PhaseTransition {
  id: string;
  at: number;
  phase: string;
  detail?: string | null;
}

interface TerminalInputDebugPanelProps {
  /** Whether the remote display iframe currently owns the keyboard. */
  focused: boolean;
  captureMode: CaptureMode;
  onCaptureModeChange: (mode: CaptureMode) => void;
  /** How many times the auto-recapture loop has re-grabbed focus. */
  recaptureAttempts: number;
  events: FocusEvent[];
  /** Guacamole / gateway errors relevant to input being blocked. */
  errors: string[];
  onRecaptureNow: () => void;
  /** Last key presses and whether they were captured by the remote display. */
  keyEvents?: KeyTraceEntry[];
  /** Session phase transitions with timestamps. */
  phaseTimeline?: PhaseTransition[];
  /** Copy the full focus/key/error report to the clipboard. */
  onCopyReport?: () => void;
  /** Tear down and recreate the Guacamole session. */
  onResetConnection?: () => void;
  /** Human-readable status of the last reset attempt. */
  resetStatus?: string | null;
  /** Why a reset is being recommended (e.g. repeated recapture failures). */
  resetReason?: string | null;
  resetting?: boolean;
  className?: string;
}

/**
 * On-screen diagnostics for keyboard input inside the remote display: shows
 * live focus state, which capture mode is active, the recapture history, the
 * key event trace, phase transitions and any gateway errors that would explain
 * why typing does not reach the VM.
 */
export function TerminalInputDebugPanel({
  focused,
  captureMode,
  onCaptureModeChange,
  recaptureAttempts,
  events,
  errors,
  onRecaptureNow,
  keyEvents = [],
  phaseTimeline = [],
  onCopyReport,
  onResetConnection,
  resetStatus,
  resetReason,
  resetting,
  className,
}: TerminalInputDebugPanelProps) {
  const capturedCount = keyEvents.filter((k) => k.captured).length;

  return (
    <div className={cn("rounded-lg border border-border bg-card/80 p-4 space-y-3 text-left", className)}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Bug className="h-4 w-4 text-primary" />
          <h3 className="text-sm font-semibold text-foreground">Terminal input diagnostics</h3>
        </div>
        <Badge variant={focused ? "default" : "secondary"} className="gap-1">
          <Keyboard className="h-3 w-3" />
          {focused ? "Keyboard captured" : "Not focused"}
        </Badge>
      </div>

      <dl className="grid grid-cols-2 gap-2 text-xs">
        <div className="rounded-md bg-muted/50 px-3 py-2">
          <dt className="text-muted-foreground">Focus state</dt>
          <dd className="font-medium text-foreground">{focused ? "iframe has focus" : "focus is on the page"}</dd>
        </div>
        <div className="rounded-md bg-muted/50 px-3 py-2">
          <dt className="text-muted-foreground">Input capture</dt>
          <dd className="font-medium text-foreground">
            {captureMode === "capture" ? "Explicit capture (auto re-grab)" : "Click to focus"}
          </dd>
        </div>
        <div className="rounded-md bg-muted/50 px-3 py-2">
          <dt className="text-muted-foreground">Recapture attempts</dt>
          <dd className="font-medium text-foreground">{recaptureAttempts}</dd>
        </div>
        <div className="rounded-md bg-muted/50 px-3 py-2">
          <dt className="text-muted-foreground">Keys seen by page</dt>
          <dd className="font-medium text-foreground">
            {keyEvents.length} ({capturedCount} captured)
          </dd>
        </div>
      </dl>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2">
          <Switch
            id="terminal-capture-mode"
            checked={captureMode === "capture"}
            onCheckedChange={(v) => onCaptureModeChange(v ? "capture" : "click")}
          />
          <Label htmlFor="terminal-capture-mode" className="text-xs text-muted-foreground">
            Keyboard capture mode
          </Label>
        </div>
        <Button size="sm" variant="outline" className="gap-2" onClick={onRecaptureNow}>
          <RefreshCw className="h-3 w-3" />
          Recapture keyboard
        </Button>
        {onCopyReport && (
          <Button size="sm" variant="outline" className="gap-2" onClick={onCopyReport}>
            <Copy className="h-3 w-3" />
            Copy debug report
          </Button>
        )}
        {onResetConnection && (
          <Button size="sm" variant="secondary" className="gap-2" onClick={onResetConnection} disabled={resetting}>
            <PlugZap className={cn("h-3 w-3", resetting && "animate-pulse")} />
            {resetting ? "Resetting…" : "Reset terminal connection"}
          </Button>
        )}
      </div>

      {(resetReason || resetStatus) && (
        <div className="space-y-1 rounded-md border border-primary/30 bg-primary/10 px-3 py-2">
          {resetReason && <p className="text-xs text-foreground">{resetReason}</p>}
          {resetStatus && <p className="text-xs text-muted-foreground">{resetStatus}</p>}
        </div>
      )}

      {errors.length > 0 && (
        <div className="space-y-1 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2">
          <p className="flex items-center gap-1.5 text-xs font-medium text-destructive">
            <AlertTriangle className="h-3 w-3" /> Gateway errors
          </p>
          {errors.map((e, i) => (
            <p key={i} className="text-xs text-foreground break-words">{e}</p>
          ))}
        </div>
      )}

      {phaseTimeline.length > 0 && (
        <div className="space-y-1">
          <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Activity className="h-3 w-3" /> Phase timeline
          </p>
          <ul className="max-h-28 space-y-1 overflow-auto">
            {phaseTimeline.map((p) => (
              <li key={p.id} className="flex justify-between gap-3 text-xs">
                <span className="text-foreground">
                  {p.phase}
                  {p.detail ? <span className="text-muted-foreground"> — {p.detail}</span> : null}
                </span>
                <span className="shrink-0 font-mono text-muted-foreground">
                  {new Date(p.at).toLocaleTimeString()}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="space-y-1">
        <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Keyboard className="h-3 w-3" /> Key event trace
        </p>
        {keyEvents.length === 0 ? (
          <p className="text-xs text-muted-foreground">No key presses recorded on this page yet.</p>
        ) : (
          <ul className="max-h-28 space-y-1 overflow-auto">
            {keyEvents.slice(0, 15).map((k) => (
              <li key={k.id} className="flex justify-between gap-3 text-xs">
                <span className="font-mono text-foreground">
                  {[...k.modifiers, k.key].join("+")}
                  <span className="text-muted-foreground"> ({k.code})</span>
                </span>
                <span className={cn("shrink-0 font-mono", k.captured ? "text-success" : "text-destructive")}>
                  {k.captured ? "captured" : "not captured"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="space-y-1">
        <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <MousePointerClick className="h-3 w-3" /> Focus activity
        </p>
        {events.length === 0 ? (
          <p className="text-xs text-muted-foreground">No focus changes recorded yet.</p>
        ) : (
          <ul className="max-h-32 space-y-1 overflow-auto">
            {events.slice(0, 12).map((ev) => (
              <li key={ev.id} className="flex justify-between gap-3 text-xs">
                <span className="text-foreground">
                  {ev.label}
                  {ev.detail ? <span className="text-muted-foreground"> — {ev.detail}</span> : null}
                </span>
                <span className="shrink-0 font-mono text-muted-foreground">
                  {new Date(ev.at).toLocaleTimeString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
