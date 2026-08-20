import { Keyboard, MousePointerClick, RefreshCw, AlertTriangle, Bug } from "lucide-react";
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
  className?: string;
}

/**
 * On-screen diagnostics for keyboard input inside the remote display: shows
 * live focus state, which capture mode is active, the recapture history and any
 * gateway errors that would explain why typing does not reach the VM.
 */
export function TerminalInputDebugPanel({
  focused,
  captureMode,
  onCaptureModeChange,
  recaptureAttempts,
  events,
  errors,
  onRecaptureNow,
  className,
}: TerminalInputDebugPanelProps) {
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
          <dt className="text-muted-foreground">Pointer events</dt>
          <dd className="font-medium text-foreground">enabled on viewport</dd>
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
      </div>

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
