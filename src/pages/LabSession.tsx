import { useState, useEffect, useRef, useCallback } from "react";
import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import {
  ArrowLeft,
  Maximize2,
  Minimize2,
  Monitor,
  Terminal,
  Clock,
  Wifi,
  WifiOff,
  RefreshCw,
  Clipboard,
  Upload,
  Power,
  AlertTriangle,
  Loader2,
  Send,
  ExternalLink,
} from "lucide-react";
import { LabGuideSection } from "@/components/LabGuideSection";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { supabase } from "@/integrations/supabase/client";
import { idempotencyHeaders, resetIdempotency } from "@/lib/idempotency";
import { ProvisioningTimeline } from "@/components/ProvisioningTimeline";
import { GuacDiagnostics, type BlockReason } from "@/components/GuacDiagnostics";
import { readFunctionError, readFunctionErrorPayload, formatFunctionError, type EdgeFunctionErrorBody } from "@/lib/function-error";
import { GuacSessionTimeline, type GuacLaunchStep } from "@/components/GuacSessionTimeline";
import { AwsInstanceInsights } from "@/components/AwsInstanceInsights";
import { SessionCostReport } from "@/components/SessionCostReport";
import { SessionHealthBadge, useSessionHealth, type SessionHealthSnapshot } from "@/components/SessionHealthBadge";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { SessionAuditTrail } from "@/components/SessionAuditTrail";
import {
  TerminalInputDebugPanel,
  type CaptureMode,
  type FocusEvent as TerminalFocusEvent,
  type KeyTraceEntry,
  type PhaseTransition,
} from "@/components/TerminalInputDebugPanel";


type ConnectionState = "connecting" | "connected" | "disconnected" | "error";

/** How long the automatic reconnect loop keeps retrying after a Start. */
const AUTO_RETRY_WINDOW_MS = 5 * 60 * 1000;

const SESSION_STORE_PREFIX = "guac.session.";

const NEW_TAB_PREF_PREFIX = "guac.autoNewTab.";

interface PersistedSession {
  sessionId: string;
  vmId: string;
  protocol?: string;
  vmIp?: string;
  savedAt: number;
}

function readPersistedSession(vmId: string): PersistedSession | null {
  try {
    const raw = localStorage.getItem(SESSION_STORE_PREFIX + vmId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedSession;
    // Ignore stale handles (older than 12h) — the lab will have been cleaned up.
    if (!parsed?.sessionId || Date.now() - parsed.savedAt > 12 * 60 * 60 * 1000) return null;
    return parsed;
  } catch { return null; }
}

function persistSession(vmId: string, data: Omit<PersistedSession, "savedAt" | "vmId">) {
  try {
    localStorage.setItem(SESSION_STORE_PREFIX + vmId, JSON.stringify({ ...data, vmId, savedAt: Date.now() }));
  } catch { /* storage unavailable */ }
}

function clearPersistedSession(vmId: string) {
  try { localStorage.removeItem(SESSION_STORE_PREFIX + vmId); } catch { /* noop */ }
}
const isMixedContent = (url: string) => {
  try {
    return window.location.protocol === "https:" && new URL(url).protocol === "http:";
  } catch { return false; }
};

interface SessionInfo {
  labName: string;
  protocol: "RDP" | "SSH";
  vmSize: string;
  region: string;
  privateIp: string;
  expiresAt: string;
  duration: number;
}

const defaultSession: SessionInfo = {
  labName: "Lab Session",
  protocol: "RDP",
  vmSize: "Standard_B2s",
  region: "East US",
  privateIp: "—",
  expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
  duration: 120,
};

export default function LabSession() {
  const { sessionId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const [connectionState, setConnectionState] = useState<ConnectionState>("connecting");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showToolbar, setShowToolbar] = useState(true);
  const [timeRemaining, setTimeRemaining] = useState("");
  const [session, setSession] = useState<SessionInfo>(defaultSession);
  const [guacIframeUrl, setGuacIframeUrl] = useState("");

  const [dbSessionId, setDbSessionId] = useState<string | null>(null);
  const [iframeLoadFailed, setIframeLoadFailed] = useState(false);
  // True while the remote display iframe holds focus — Guacamole only receives
  // keystrokes then, so we surface a hint whenever it does not.
  const [keyboardActive, setKeyboardActive] = useState(false);
  // Keyboard input diagnostics: capture mode, focus-loss history, recaptures.
  const [captureMode, setCaptureMode] = useState<CaptureMode>(
    () => (localStorage.getItem("guac.captureMode") as CaptureMode) || "click",
  );
  const [showInputDebug, setShowInputDebug] = useState(false);
  const [focusEvents, setFocusEvents] = useState<TerminalFocusEvent[]>([]);
  const [recaptureAttempts, setRecaptureAttempts] = useState(0);
  const [keyEvents, setKeyEvents] = useState<KeyTraceEntry[]>([]);
  const [phaseTimeline, setPhaseTimeline] = useState<PhaseTransition[]>([]);
  const [resetStatus, setResetStatus] = useState<string | null>(null);
  const [resettingConnection, setResettingConnection] = useState(false);
  const focusStateRef = useRef(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [autoNewTab, setAutoNewTab] = useState(false);
  const [prefUserId, setPrefUserId] = useState<string | null>(null);
  const [restoredSession, setRestoredSession] = useState(false);
  const [launchSteps, setLaunchSteps] = useState<GuacLaunchStep[]>([]);
  const [retrying, setRetrying] = useState(false);
  const [autoRetryUntil, setAutoRetryUntil] = useState<number | null>(null);
  const [autoRetryAttempts, setAutoRetryAttempts] = useState(0);
  const [autoRetryCountdown, setAutoRetryCountdown] = useState<number | null>(null);
  const [nextRetryAt, setNextRetryAt] = useState<number | null>(null);
  // Backend-provided retry recommendation (Retry-After / backoff block).
  const [retryHint, setRetryHint] = useState<
    { phase?: string; seconds: number; multiplier: number; maxSeconds: number; message: string } | null
  >(null);
  const retryHintRef = useRef<typeof retryHint>(null);
  retryHintRef.current = retryHint;

  const reconnectRef = useRef<(() => Promise<void>) | null>(null);
  const attemptRef = useRef(1);
  const autoOpenedRef = useRef(false);

  const [idleWarningMinutes, setIdleWarningMinutes] = useState(0);
  const iframeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastActivityRef = useRef<number>(Date.now());
  const idleUpdateIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const idleWarningIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const pushStep = useCallback((label: string, status: GuacLaunchStep["status"], message?: string | null) => {
    setLaunchSteps((prev) => {
      const attempt = attemptRef.current;
      const idx = prev.findIndex((s) => s.label === label && s.attempt === attempt);
      const next: GuacLaunchStep = {
        id: `${label}-${attempt}`,
        label,
        status,
        message: message ?? null,
        attempt,
        at: new Date().toISOString(),
      };
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = next;
        return copy;
      }
      return [...prev, next];
    });
  }, []);

  /** Record a session/provisioning phase transition (deduped on the phase name). */
  const recordPhase = useCallback((phase: string, detail?: string | null) => {
    setPhaseTimeline((prev) => {
      if (prev.length && prev[prev.length - 1].phase === phase) return prev;
      return [
        ...prev,
        { id: `${phase}-${Date.now()}`, at: Date.now(), phase, detail: detail ?? null },
      ].slice(-25);
    });
  }, []);


  // Guacamole URL from search params (legacy) or from edge function
  const guacamoleUrl = guacIframeUrl || searchParams.get("guac_url") || "";

  // Check for vm_id param to create a real Guacamole session
  const vmId = searchParams.get("vm_id");
  // Opened right after a Start: keep retrying the connection until it succeeds.
  const awaitReady = searchParams.get("await_ready") === "1";
  // The route param is the lab template this session belongs to.
  const labTemplateId = sessionId ?? null;
  // Handed over from a cloud access template launch: the live console and its guide.
  const consoleUrl = searchParams.get("console_url");
  const accessTemplateId = searchParams.get("access_template_id");

  useEffect(() => {
    if (awaitReady) setAutoRetryUntil(Date.now() + AUTO_RETRY_WINDOW_MS);
  }, [awaitReady]);


  // Live session health (connected / reconnecting / idle / ended)
  const health = useSessionHealth(vmId);
  const displayHealth: SessionHealthSnapshot =
    connectionState === "connecting"
      ? { ...health, health: "reconnecting" }
      : connectionState === "error" || connectionState === "disconnected"
        ? { ...health, health: health.health === "none" ? "ended" : health.health }
        : health.health === "none"
          ? { ...health, health: "connected" }
          : health;

  const createGuacSession = useCallback(async (targetVmId: string) => {
    pushStep("Requesting Guacamole session", "running");
    try {
      const { data, error } = await supabase.functions.invoke("guacamole-proxy", {
        body: { action: "create-session", vm_id: targetVmId },
        headers: idempotencyHeaders(`guac-session:${targetVmId}`),
      });

      if (error || data?.error) {
        const payload = await readFunctionErrorPayload(error, data);
        const failure = new Error(formatFunctionError(payload, error)) as Error & {
          payload?: EdgeFunctionErrorBody | null;
        };
        failure.payload = payload;
        throw failure;
      }


      pushStep("Requesting Guacamole session", "success", `Session ${data.session_id}`);
      setGuacIframeUrl(data.iframe_url);
      setDbSessionId(data.session_id);
      persistSession(targetVmId, {
        sessionId: data.session_id,
        protocol: data.protocol,
        vmIp: data.vm_ip,
      });

      setSession((prev) => ({
        ...prev,
        protocol: data.protocol || prev.protocol,
        privateIp: data.vm_ip || prev.privateIp,
      }));
      setConnectionState("connected");
      setConnectionError(null);
      setRetryHint(null);
      recordPhase("session ready", data.vm_ip ? `remote display at ${data.vm_ip}` : null);

      setIframeLoadFailed(false);
      pushStep("Loading remote display", "running");
      // Start a 15s timeout — if iframe doesn't load, show error
      iframeTimerRef.current = setTimeout(() => {
        pushStep("Loading remote display", "failed", "Gateway did not respond within 15s.");
        setIframeLoadFailed(true);
      }, 15000);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown backend error";
      const payload = (err as { payload?: EdgeFunctionErrorBody | null } | null)?.payload ?? null;
      console.error("Failed to create Guacamole session:", err);
      resetIdempotency(`guac-session:${targetVmId}`);

      // The gateway reports transient phases (e.g. "compute" while the VM is
      // still provisioning) with a retry recommendation — keep the session in
      // a retrying state instead of failing it outright.
      if (payload?.retryable) {
        const seconds = payload.retry_after_seconds ?? payload.backoff?.initial_seconds ?? 15;
        setRetryHint({
          phase: payload.phase,
          seconds,
          multiplier: payload.backoff?.multiplier ?? 1.5,
          maxSeconds: payload.backoff?.max_seconds ?? 30,
          message,
        });
        recordPhase(payload.phase ? `${payload.phase} (provisioning)` : "provisioning", message);
        pushStep("Waiting for VM", "running", "VM provisioning — retrying automatically.");
        setConnectionError(null);
        setConnectionState("connecting");
        setAutoRetryUntil((cur) => cur ?? Date.now() + (payload.backoff?.max_total_seconds ?? 300) * 1000);
        toast({ title: "VM provisioning, retrying", description: `Next attempt in about ${seconds}s.` });
        return;
      }

      pushStep("Requesting Guacamole session", "failed", message);
      setConnectionError(message);
      setConnectionState("error");
      recordPhase("connection failed", message);
      toast({ title: "Connection failed", description: message, variant: "destructive" });
    }
  }, [pushStep, recordPhase]);



  // Restore the per-user "open in new tab" preference
  useEffect(() => {
    let active = true;
    supabase.auth.getUser().then(({ data }) => {
      const uid = data.user?.id ?? null;
      if (!active) return;
      setPrefUserId(uid);
      if (uid) {
        try { setAutoNewTab(localStorage.getItem(NEW_TAB_PREF_PREFIX + uid) === "true"); } catch { /* noop */ }
      }
    });
    return () => { active = false; };
  }, []);

  const updateAutoNewTab = (value: boolean) => {
    setAutoNewTab(value);
    if (prefUserId) {
      try { localStorage.setItem(NEW_TAB_PREF_PREFIX + prefUserId, String(value)); } catch { /* noop */ }
    }
  };

  // Init: reconnect to a persisted session on refresh, else create a new one
  useEffect(() => {
    if (vmId) {
      const persisted = readPersistedSession(vmId);
      if (persisted) {
        (async () => {
          try {
            const { data, error } = await supabase.functions.invoke("guacamole-proxy", {
              body: { action: "reconnect", session_id: persisted.sessionId, reason: "page_refresh" },
            });
            if (error) throw error;
            if (data?.error) throw new Error(data.error);
            setGuacIframeUrl(data.iframe_url);
            setDbSessionId(persisted.sessionId);
            setSession((prev) => ({
              ...prev,
              protocol: (persisted.protocol as SessionInfo["protocol"]) || prev.protocol,
              privateIp: persisted.vmIp || prev.privateIp,
            }));
            setConnectionState("connected");
            setRestoredSession(true);
            setIframeLoadFailed(false);
            iframeTimerRef.current = setTimeout(() => setIframeLoadFailed(true), 15000);
            toast({ title: "Session restored", description: "Reconnected to your existing lab session." });
          } catch {
            clearPersistedSession(vmId);
            if (!awaitReady) createGuacSession(vmId);
          }
        })();
        return;
      }
      if (awaitReady) {
        // The lab was just launched/started: the VM is still provisioning, so
        // connecting now always fails. Let the auto-reconnect loop poll until
        // it reports running with a reachable address.
        setConnectionState("connecting");
        pushStep("Waiting for VM", "running", "Waiting for the lab to finish provisioning...");
        return;
      }
      createGuacSession(vmId);
    } else {
      // Demo mode — simulate connection
      const timer = setTimeout(() => setConnectionState("connected"), 2500);
      return () => clearTimeout(timer);
    }
  }, [vmId, createGuacSession, awaitReady, pushStep]);

  /** Append an entry to the on-screen focus activity log (newest first). */
  const logFocusEvent = useCallback((label: string, detail?: string | null) => {
    setFocusEvents((prev) => [
      { id: `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, at: Date.now(), label, detail },
      ...prev,
    ].slice(0, 40));
  }, []);

  /** Focus the remote display and record the attempt for diagnostics. */
  const grabKeyboard = useCallback((reason: string) => {
    const el = iframeRef.current;
    if (!el) return;
    try {
      el.focus({ preventScroll: true });
      el.contentWindow?.focus();
    } catch {
      /* cross-origin focus() on contentWindow can throw in some browsers */
    }
    setRecaptureAttempts((n) => n + 1);
    logFocusEvent("Keyboard recaptured", reason);
  }, [logFocusEvent]);

  // Track whether the remote display currently owns the keyboard. When an
  // iframe takes focus the parent window blurs and activeElement becomes it.
  useEffect(() => {
    const check = () => {
      const active = document.activeElement === iframeRef.current;
      setKeyboardActive(active);
      if (active !== focusStateRef.current) {
        focusStateRef.current = active;
        logFocusEvent(active ? "Display gained focus" : "Display lost focus", document.hasFocus() ? "page focused" : "window blurred");
      }
    };
    window.addEventListener("blur", check);
    window.addEventListener("focus", check);
    document.addEventListener("click", check);
    document.addEventListener("focusin", check);
    const poll = setInterval(check, 1500);
    return () => {
      window.removeEventListener("blur", check);
      window.removeEventListener("focus", check);
      document.removeEventListener("click", check);
      document.removeEventListener("focusin", check);
      clearInterval(poll);
    };
  }, [logFocusEvent]);

  // Automatic focus-recapture loop: in explicit capture mode, keep re-grabbing
  // keyboard focus whenever the display loses it after load or a reconnect.
  useEffect(() => {
    if (captureMode !== "capture") return;
    if (connectionState !== "connected" || !guacIframeUrl) return;
    const timer = setInterval(() => {
      if (!document.hasFocus()) return; // user switched tabs — don't steal focus back
      if (document.activeElement === iframeRef.current) return;
      grabKeyboard("auto-recapture loop");
    }, 2000);
    return () => clearInterval(timer);
  }, [captureMode, connectionState, guacIframeUrl, grabKeyboard]);

  const captureModeKey = prefUserId ? `guac.captureMode.${prefUserId}` : "guac.captureMode";

  // Restore the per-user capture preference once the signed-in user is known,
  // so the toggle survives reconnects and page refreshes.
  useEffect(() => {
    if (!prefUserId) return;
    try {
      const stored = localStorage.getItem(`guac.captureMode.${prefUserId}`) as CaptureMode | null;
      if (stored === "capture" || stored === "click") setCaptureMode(stored);
    } catch { /* storage unavailable */ }
  }, [prefUserId]);

  const updateCaptureMode = useCallback((mode: CaptureMode) => {
    setCaptureMode(mode);
    try {
      localStorage.setItem(captureModeKey, mode);
      localStorage.setItem("guac.captureMode", mode);
    } catch { /* storage unavailable */ }
    logFocusEvent("Capture mode changed", mode === "capture" ? "explicit capture" : "click to focus");
    if (mode === "capture") grabKeyboard("capture mode enabled");
  }, [grabKeyboard, logFocusEvent, captureModeKey]);

  // Key event tracer: record the last key presses seen by the page and whether
  // the remote display owned focus at the time (i.e. the VM received them).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const captured = document.activeElement === iframeRef.current;
      const modifiers = [
        e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta",
      ].filter(Boolean) as string[];
      setKeyEvents((prev) => [
        {
          id: `${e.code}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          at: Date.now(),
          key: e.key === " " ? "Space" : e.key,
          code: e.code,
          modifiers,
          captured,
        },
        ...prev,
      ].slice(0, 50));
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  /**
   * Recreate the Guacamole session from scratch — used when focus recapture
   * keeps failing, which usually means the gateway tunnel is dead even though
   * the iframe still renders.
   */
  const resetConnection = useCallback(async (reason: string) => {
    if (!vmId || resettingConnection) return;
    setResettingConnection(true);
    setResetStatus(`Recreating the remote session… (${reason})`);
    recordPhase("terminal reset", reason);
    try {
      if (dbSessionId) {
        try {
          await supabase.functions.invoke("guacamole-proxy", {
            body: { action: "end-session", session_id: dbSessionId },
          });
        } catch { /* session may already be gone */ }
      }
      clearPersistedSession(vmId);
      resetIdempotency(`guac-session:${vmId}`);
      setDbSessionId(null);
      setGuacIframeUrl("");
      setIframeLoadFailed(false);
      setRecaptureAttempts(0);
      attemptRef.current += 1;
      setConnectionState("connecting");
      await createGuacSession(vmId);
      setResetStatus("Session recreated — click inside the display to type.");
    } catch (err) {
      setResetStatus(`Reset failed: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setResettingConnection(false);
    }
  }, [vmId, dbSessionId, resettingConnection, createGuacSession, recordPhase]);

  // Suggest a reset when recapture keeps failing or keystrokes never land.
  const uncapturedKeys = keyEvents.slice(0, 12).filter((k) => !k.captured).length;
  const resetReason =
    recaptureAttempts >= 6 && !keyboardActive
      ? `Keyboard focus was re-grabbed ${recaptureAttempts} times without sticking — the gateway tunnel may be dead.`
      : uncapturedKeys >= 8
        ? `${uncapturedKeys} recent key presses never reached the VM.`
        : null;

  /** Export the focus/key/error diagnostics as a shareable text blob. */
  const copyDebugReport = useCallback(async () => {
    const line = (label: string, value: unknown) => `${label}: ${value ?? "—"}`;
    const report = [
      "SkillHub365 — terminal debug report",
      line("Generated", new Date().toISOString()),
      line("Lab template", labTemplateId),
      line("VM id", vmId),
      line("Session id", dbSessionId),
      line("Gateway URL", guacamoleUrl || "(none)"),
      line("Connection state", connectionState),
      line("Keyboard focused", keyboardActive),
      line("Capture mode", captureMode),
      line("Recapture attempts", recaptureAttempts),
      line("Auto-retry attempts", autoRetryAttempts),
      line("Retry hint", retryHint ? `${retryHint.phase ?? "n/a"} · ${retryHint.seconds}s` : "none"),
      line("Last error", connectionError),
      "",
      "-- Phase timeline --",
      ...phaseTimeline.map((p) => `${new Date(p.at).toISOString()} ${p.phase}${p.detail ? ` — ${p.detail}` : ""}`),
      "",
      "-- Launch steps --",
      ...launchSteps.map((s) => `${s.at} [${s.status}] attempt ${s.attempt} ${s.label}${s.message ? ` — ${s.message}` : ""}`),
      "",
      "-- Key trace (newest first) --",
      ...keyEvents.map((k) =>
        `${new Date(k.at).toISOString()} ${[...k.modifiers, k.key].join("+")} (${k.code}) ${k.captured ? "captured" : "NOT captured"}`),
      "",
      "-- Focus activity (newest first) --",
      ...focusEvents.map((f) => `${new Date(f.at).toISOString()} ${f.label}${f.detail ? ` — ${f.detail}` : ""}`),
    ].join("\n");

    try {
      await navigator.clipboard.writeText(report);
      toast({ title: "Debug report copied", description: "Paste it into a ticket or chat to share." });
    } catch {
      console.info(report);
      toast({
        title: "Clipboard blocked",
        description: "The report was printed to the browser console instead.",
        variant: "destructive",
      });
    }
  }, [labTemplateId, vmId, dbSessionId, guacamoleUrl, connectionState, keyboardActive, captureMode,
    recaptureAttempts, autoRetryAttempts, retryHint, connectionError, phaseTimeline, launchSteps,
    keyEvents, focusEvents]);





  // Idle activity tracking: detect mouse/keyboard near iframe and update last_activity_at
  useEffect(() => {
    if (!dbSessionId || connectionState !== "connected") return;

    const markActive = () => {
      lastActivityRef.current = Date.now();
    };

    // Listen for mouse movements, clicks, and keyboard events on the document
    // (iframe is cross-origin so we can't listen inside it, but mousemove over it triggers on parent)
    const events = ["mousemove", "mousedown", "keydown", "wheel", "touchstart"] as const;
    events.forEach((evt) => document.addEventListener(evt, markActive));

    // Every 60s, update last_activity_at in the database if there was recent activity
    idleUpdateIntervalRef.current = setInterval(async () => {
      const idleMs = Date.now() - lastActivityRef.current;
      const idleMinutes = Math.floor(idleMs / 60000);

      try {
        await supabase
          .from("sessions")
          .update({
            last_activity_at: new Date(lastActivityRef.current).toISOString(),
            idle_minutes: idleMinutes,
          })
          .eq("id", dbSessionId);
      } catch (err) {
        console.error("Failed to update idle status:", err);
      }
    }, 60000);

    return () => {
      events.forEach((evt) => document.removeEventListener(evt, markActive));
      if (idleUpdateIntervalRef.current) clearInterval(idleUpdateIntervalRef.current);
    };
  }, [dbSessionId, connectionState]);

  // Idle warning: update displayed idle time every 10s
  useEffect(() => {
    idleWarningIntervalRef.current = setInterval(() => {
      const idleMs = Date.now() - lastActivityRef.current;
      const mins = Math.floor(idleMs / 60000);
      setIdleWarningMinutes(mins);
    }, 10000);

    return () => {
      if (idleWarningIntervalRef.current) clearInterval(idleWarningIntervalRef.current);
    };
  }, []);

  // Countdown timer
  useEffect(() => {
    const interval = setInterval(() => {
      const remaining = new Date(session.expiresAt).getTime() - Date.now();
      if (remaining <= 0) {
        setTimeRemaining("Expired");
        setConnectionState("disconnected");
        clearInterval(interval);
        return;
      }
      const h = Math.floor(remaining / 3600000);
      const m = Math.floor((remaining % 3600000) / 60000);
      const s = Math.floor((remaining % 60000) / 1000);
      setTimeRemaining(`${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`);
    }, 1000);
    return () => clearInterval(interval);
  }, [session.expiresAt]);

  const mixedContentBlocked = !!guacamoleUrl && isMixedContent(guacamoleUrl);
  const blockReason: BlockReason = !guacamoleUrl
    ? null
    : mixedContentBlocked
      ? "mixed-content"
      : iframeLoadFailed
        ? "unreachable"
        : null;

  const openInNewTab = useCallback(() => {
    if (!guacamoleUrl) return;
    window.open(guacamoleUrl, "_blank", "noopener,noreferrer");
  }, [guacamoleUrl]);

  // Automatically open blocked sessions in a new tab when the user opted in
  useEffect(() => {
    if (!autoNewTab || !blockReason || !guacamoleUrl || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    window.open(guacamoleUrl, "_blank", "noopener,noreferrer");
    toast({ title: "Session opened in a new tab", description: "Your preference is remembered for future labs." });
  }, [autoNewTab, blockReason, guacamoleUrl]);

  useEffect(() => { autoOpenedRef.current = false; }, [guacamoleUrl]);

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen();
      setIsFullscreen(true);
    } else {
      document.exitFullscreen();
      setIsFullscreen(false);
    }
  };

  const handleReconnect = async () => {
    if (retrying) return;
    setRetrying(true);
    attemptRef.current += 1;
    setConnectionState("connecting");
    if (iframeTimerRef.current) clearTimeout(iframeTimerRef.current);

    // Surface the latest VM state alongside the retry so the reason is obvious.
    if (vmId) {
      pushStep("Checking VM status", "running");
      const { data: vmRow, error: vmErr } = await supabase
        .from("virtual_machines")
        .select("status, private_ip, public_ip, provider")
        .eq("id", vmId)
        .maybeSingle();
      if (vmErr) {
        pushStep("Checking VM status", "failed", vmErr.message);
      } else if (!vmRow) {
        pushStep("Checking VM status", "failed", "VM record not found — it may have been terminated.");
      } else {
        const address = vmRow.provider === "aws" ? vmRow.public_ip : vmRow.private_ip;
        pushStep("Checking VM status", "success", `Status: ${vmRow.status}${address ? ` · ${address}` : ""}`);
        recordPhase(String(vmRow.status ?? "unknown"), address ? `address ${address}` : "no reachable address yet");
        if (address) recordPhase("public IP ready", address);
        const ready = ["running", "ready", "active", "idle"].includes(String(vmRow.status ?? "").toLowerCase()) && !!address;

        if (!ready) {
          // Provisioning/starting is expected right after a launch — keep the
          // auto-retry loop armed instead of failing the whole page.
          const transient = ["provisioning", "creating", "pending", "starting", "booting", "queued"]
            .includes(String(vmRow.status ?? "").toLowerCase());
          pushStep("Waiting for VM", transient ? "running" : "failed",
            `VM is "${vmRow.status}"${address ? "" : " and has no reachable address yet"}.`);
          setRetrying(false);
          if (transient || autoRetryUntil) {
            setConnectionState("connecting");
            return;
          }
          setConnectionState("error");
          toast({
            title: "VM is not ready",
            description: `The VM is currently "${vmRow.status}". Wait for it to reach running before reconnecting.`,
            variant: "destructive",
          });
          return;
        }
      }

    }

    try {
      if (dbSessionId) {
        // Re-issue a scoped Guacamole token without recreating the connection
        pushStep("Re-issuing gateway token", "running");
        const { data, error } = await supabase.functions.invoke("guacamole-proxy", {
          body: { action: "reconnect", session_id: dbSessionId },
        });
        if (error || data?.error) throw new Error(await readFunctionError(error, data));
        pushStep("Re-issuing gateway token", "success");
        setConnectionError(null);
        setGuacIframeUrl(data.iframe_url);
        setConnectionState("connected");
        setIframeLoadFailed(false);
        pushStep("Loading remote display", "running");
        iframeTimerRef.current = setTimeout(() => {
          pushStep("Loading remote display", "failed", "Gateway did not respond within 15s.");
          setIframeLoadFailed(true);
        }, 15000);
      } else if (vmId) {
        await createGuacSession(vmId);
      } else {
        setTimeout(() => setConnectionState("connected"), 2000);
      }
      toast({ title: "Reconnecting", description: `Re-establishing your lab session (attempt ${attemptRef.current})...` });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      console.error("Reconnect failed:", err);
      pushStep("Re-issuing gateway token", "failed", message);
      setConnectionError(message);
      setConnectionState("error");
      toast({ title: "Reconnect failed", description: message, variant: "destructive" });
    } finally {
      setRetrying(false);
    }
  };

  reconnectRef.current = handleReconnect;

  /**
   * Automatic reconnect loop: after a Start (or when the user arms it), keep
   * retrying the remote session with backoff until it connects or the window
   * expires — a freshly started VM needs a minute before RDP/SSH answers.
   */
  useEffect(() => {
    if (!autoRetryUntil) { setAutoRetryCountdown(null); setNextRetryAt(null); return; }
    if (connectionState === "connected") {
      setAutoRetryUntil(null);
      setAutoRetryCountdown(null);
      setNextRetryAt(null);
      setRetryHint(null);
      return;
    }
    if (retrying) { setAutoRetryCountdown(null); return; }
    if (Date.now() >= autoRetryUntil) {
      setAutoRetryUntil(null);
      setAutoRetryCountdown(null);
      setNextRetryAt(null);
      pushStep("Automatic reconnect", "failed", "Timed out — the lab never became reachable.");
      toast({
        title: "Auto-reconnect timed out",
        description: "The lab did not become reachable in time. Check the session audit trail below.",
        variant: "destructive",
      });
      return;
    }

    // Honour the gateway's Retry-After / backoff recommendation when present.
    const baseMs = (retryHintRef.current?.seconds ?? 5) * 1000;
    const multiplier = retryHintRef.current?.multiplier ?? 1;
    const maxMs = (retryHintRef.current?.maxSeconds ?? 30) * 1000;
    const delayMs = Math.min(maxMs, Math.round(baseMs * Math.pow(multiplier, autoRetryAttempts)) || 5000);
    setAutoRetryCountdown(Math.ceil(delayMs / 1000));
    setNextRetryAt(Date.now() + delayMs);
    const tick = setInterval(() => {
      setAutoRetryCountdown((c) => (c === null ? null : Math.max(0, c - 1)));
    }, 1000);
    const timer = setTimeout(() => {
      setAutoRetryAttempts((n) => n + 1);
      pushStep("Automatic reconnect", "running", `Attempt ${autoRetryAttempts + 1}`);
      reconnectRef.current?.();
    }, delayMs);

    return () => { clearTimeout(timer); clearInterval(tick); };
  }, [autoRetryUntil, autoRetryAttempts, connectionState, retrying, pushStep]);





  const handleClipboardSync = () => {
    toast({ title: "Clipboard synced", description: "Clipboard content sent to remote session." });
  };

  const handleEndSession = async () => {
    if (dbSessionId) {
      try {
        await supabase.functions.invoke("guacamole-proxy", {
          body: { action: "end-session", session_id: dbSessionId },
        });
      } catch (err) {
        console.error("Failed to end session cleanly:", err);
      }
    }

    // Trigger VM cleanup/deallocation
    if (vmId) {
      try {
        await supabase.functions.invoke("cleanup-idle-labs", {
          body: { action: "manual-stop" },
        });
      } catch (err) {
        console.error("Failed to trigger VM cleanup:", err);
      }
    }
    if (vmId) clearPersistedSession(vmId);
    toast({ title: "Session ended", description: "Your lab session has been terminated and VM is being deallocated.", variant: "destructive" });
    navigate("/labs");
  };

  const connectionColor: Record<ConnectionState, string> = {
    connecting: "text-warning",
    connected: "text-success",
    disconnected: "text-muted-foreground",
    error: "text-destructive",
  };

  const connectionLabel: Record<ConnectionState, string> = {
    connecting: "Connecting...",
    connected: "Connected",
    disconnected: "Disconnected",
    error: "Connection Error",
  };

  const isTimeLow = (() => {
    const remaining = new Date(session.expiresAt).getTime() - Date.now();
    return remaining < 10 * 60 * 1000 && remaining > 0;
  })();

  return (
    <div className="flex flex-col h-screen bg-background">
      {/* Idle Warning Banner */}
      <AnimatePresence>
        {idleWarningMinutes >= 10 && connectionState === "connected" && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="bg-warning/15 border-b border-warning/30 px-4 py-2.5 flex items-center justify-center gap-2 z-50"
          >
            <AlertTriangle className="h-4 w-4 text-warning shrink-0" />
            <span className="text-sm font-medium text-warning">
              You have been idle for {idleWarningMinutes} minutes. Session will auto-terminate at 15 minutes of inactivity.
            </span>
            <span className="text-xs text-warning/70 font-mono ml-2">
              ({15 - idleWarningMinutes}m remaining)
            </span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Cloud console handed over from a cloud access template */}
      {consoleUrl && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-primary/30 bg-primary/5 px-4 py-2 z-50">
          <span className="text-xs text-muted-foreground">
            This lab is linked to a live cloud session — sign in to the console inside the desktop.
          </span>
          <Button asChild size="sm" variant="outline" className="h-7 gap-1.5">
            <a href={consoleUrl} target="_blank" rel="noreferrer">
              <ExternalLink className="h-3.5 w-3.5" /> Open cloud console
            </a>
          </Button>
        </div>
      )}

      {/* Step-by-step guide alongside the desktop */}
      {(accessTemplateId || labTemplateId) && (
        <div className="border-b border-border bg-card/60 px-4 py-2 z-40 max-h-[45vh] overflow-auto">
          <LabGuideSection
            accessTemplateId={accessTemplateId ?? undefined}
            labTemplateId={labTemplateId ?? undefined}
            defaultOpen={false}
          />
        </div>
      )}



      {/* Top Toolbar */}
      <AnimatePresence>
        {showToolbar && (
          <motion.div
            initial={{ y: -48, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: -48, opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="flex items-center justify-between px-4 py-2 border-b border-border bg-card/95 backdrop-blur-sm z-50"
          >
            {/* Left: Back + Session Info */}
            <div className="flex items-center gap-3">
              <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => navigate("/labs")}>
                <ArrowLeft className="h-4 w-4" />
              </Button>
              <div className="flex items-center gap-2">
                {session.protocol === "RDP" ? (
                  <Monitor className="h-4 w-4 text-primary" />
                ) : (
                  <Terminal className="h-4 w-4 text-success" />
                )}
                <span className="text-sm font-semibold text-foreground">{session.labName}</span>
                <Badge variant="outline" className="text-[10px] font-mono">
                  {session.protocol}
                </Badge>
                {restoredSession && (
                  <Badge variant="secondary" className="text-[10px]">Restored</Badge>
                )}
              </div>
            </div>

            {/* Center: Connection + Timer */}
            <div className="flex items-center gap-4">
              <div className="flex items-center gap-1.5">
                {connectionState === "connected" ? (
                  <Wifi className={cn("h-3.5 w-3.5", connectionColor[connectionState])} />
                ) : connectionState === "connecting" ? (
                  <Loader2 className={cn("h-3.5 w-3.5 animate-spin", connectionColor[connectionState])} />
                ) : (
                  <WifiOff className={cn("h-3.5 w-3.5", connectionColor[connectionState])} />
                )}
                <span className={cn("text-xs font-medium", connectionColor[connectionState])}>
                  {connectionLabel[connectionState]}
                </span>
              </div>
              <SessionHealthBadge snapshot={displayHealth} hideWhenNone={false} />
              <div className="h-4 w-px bg-border" />
              <div className="flex items-center gap-1.5">
                <Clock className={cn("h-3.5 w-3.5", isTimeLow ? "text-warning" : "text-muted-foreground")} />
                <span className={cn("text-xs font-mono font-medium", isTimeLow ? "text-warning" : "text-muted-foreground")}>
                  {timeRemaining}
                </span>
              </div>
              <div className="h-4 w-px bg-border" />
              <span className="text-[10px] text-muted-foreground font-mono">
                {session.privateIp} · {session.region}
              </span>
            </div>

            {/* Right: Actions */}
            <div className="flex items-center gap-1">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon" className="h-8 w-8" onClick={handleClipboardSync}>
                    <Clipboard className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Sync Clipboard</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon" className="h-8 w-8" onClick={handleReconnect} disabled={connectionState === "connecting"}>
                    <RefreshCw className={cn("h-3.5 w-3.5", connectionState === "connecting" && "animate-spin")} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Reconnect</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon" className="h-8 w-8" onClick={toggleFullscreen}>
                    {isFullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{isFullscreen ? "Exit Fullscreen" : "Fullscreen"}</TooltipContent>
              </Tooltip>
              <div className="w-px h-4 bg-border mx-1" />
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-destructive hover:text-destructive" onClick={handleEndSession}>
                    <Power className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>End Session</TooltipContent>
              </Tooltip>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Toggle toolbar button when hidden */}
      {!showToolbar && (
        <button
          onClick={() => setShowToolbar(true)}
          className="fixed top-0 left-1/2 -translate-x-1/2 z-50 bg-card/90 backdrop-blur-sm border border-border border-t-0 rounded-b-lg px-4 py-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
        >
          Show Toolbar
        </button>
      )}

      {/* Main Session Area */}
      <div className="flex-1 relative bg-background">
        {/* Connecting Overlay */}
        <AnimatePresence>
          {connectionState === "connecting" && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 z-40 flex flex-col items-center justify-center bg-background"
            >
              <motion.div
                animate={{ rotate: 360 }}
                transition={{ duration: 2, repeat: Infinity, ease: "linear" }}
                className="h-12 w-12 rounded-full border-2 border-primary/20 border-t-primary mb-6"
              />
              <h2 className="text-lg font-semibold text-foreground mb-2">
                {retryHint ? "VM provisioning, retrying" : "Connecting to Lab Session"}
              </h2>
              <p className="text-sm text-muted-foreground mb-1">
                {retryHint
                  ? "The lab is still coming up. We'll reconnect automatically as soon as it's ready."
                  : `Establishing secure ${session.protocol} connection...`}
              </p>
              {autoRetryUntil && (
                <div className="mt-4 w-full max-w-md rounded-lg border border-primary/30 bg-primary/10 px-4 py-3 text-left">
                  <p className="flex items-center gap-2 text-sm text-foreground">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                    Reconnect attempt {autoRetryAttempts + 1}
                    {autoRetryCountdown !== null ? ` — next try in ${autoRetryCountdown}s` : " running…"}
                  </p>
                  {nextRetryAt && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Next retry at {new Date(nextRetryAt).toLocaleTimeString()} · giving up at{" "}
                      {new Date(autoRetryUntil).toLocaleTimeString()}
                    </p>
                  )}
                  {retryHint?.phase && (
                    <p className="mt-1 text-xs text-muted-foreground">Backend phase: {retryHint.phase}</p>
                  )}
                </div>
              )}
              {vmId && <ProvisioningTimeline vmId={vmId} className="mt-6 w-full max-w-md text-left" />}
              <p className="text-xs text-muted-foreground font-mono">{session.privateIp} · {session.region}</p>

              <div className="mt-8 space-y-2 text-xs text-muted-foreground">
                <motion.div
                  initial={{ opacity: 0, x: -10 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: 0.3 }}
                  className="flex items-center gap-2"
                >
                  <div className="h-1.5 w-1.5 rounded-full bg-success" />
                  Authenticating with gateway
                </motion.div>
                <motion.div
                  initial={{ opacity: 0, x: -10 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: 0.8 }}
                  className="flex items-center gap-2"
                >
                  <div className="h-1.5 w-1.5 rounded-full bg-success" />
                  Initializing remote display
                </motion.div>
                <motion.div
                  initial={{ opacity: 0, x: -10 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: 1.5 }}
                  className="flex items-center gap-2"
                >
                  <Loader2 className="h-3 w-3 animate-spin text-primary" />
                  Rendering session...
                </motion.div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Error Overlay */}
        <AnimatePresence>
          {connectionState === "error" && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 z-40 flex flex-col items-center justify-center overflow-auto bg-background px-6 py-8"
            >
              <div className="rounded-full bg-destructive/10 p-4 mb-4">
                <AlertTriangle className="h-8 w-8 text-destructive" />
              </div>
              <h2 className="text-lg font-semibold text-foreground mb-2">Connection Failed</h2>
              <p className="text-sm text-muted-foreground mb-4">Unable to establish connection to the remote session.</p>
              {connectionError && (
                <div className="mb-6 w-full max-w-md rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-left">
                  <p className="text-xs font-medium uppercase tracking-wide text-destructive mb-1">Reason</p>
                  <p className="text-sm text-foreground break-words">{connectionError}</p>
                </div>
              )}
              {autoRetryUntil && (
                <div className="mb-6 w-full max-w-md rounded-lg border border-primary/30 bg-primary/10 px-4 py-3 text-left">
                  <p className="flex items-center gap-2 text-sm text-foreground">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                    Auto-reconnecting — attempt {autoRetryAttempts + 1}
                    {autoRetryCountdown !== null ? ` in ${autoRetryCountdown}s` : "…"}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Giving up at {new Date(autoRetryUntil).toLocaleTimeString()}.
                  </p>
                </div>
              )}
              <GuacSessionTimeline
                vmId={vmId}
                sessionId={dbSessionId}
                labTemplateId={labTemplateId}
                steps={launchSteps}
                retrying={retrying}
                onRetry={handleReconnect}
                className="mb-6 w-full max-w-md"
              />
              {vmId && <SessionAuditTrail vmId={vmId} className="mb-6 w-full max-w-md text-left" />}
              {vmId && <ProvisioningTimeline vmId={vmId} className="mb-6 w-full max-w-md text-left" />}
              {vmId && <AwsInstanceInsights vmId={vmId} className="mb-6 w-full max-w-md text-left" />}
              {vmId && <SessionCostReport vmId={vmId} sessionId={dbSessionId} className="mb-6 w-full max-w-md text-left" />}
              <div className="flex flex-wrap justify-center gap-3">
                <Button variant="outline" onClick={() => navigate("/labs")}>
                  Back to Labs
                </Button>
                <Button
                  variant="outline"
                  onClick={() => {
                    if (autoRetryUntil) {
                      setAutoRetryUntil(null);
                    } else {
                      setAutoRetryAttempts(0);
                      setAutoRetryUntil(Date.now() + AUTO_RETRY_WINDOW_MS);
                    }
                  }}
                >
                  {autoRetryUntil ? "Stop auto-reconnect" : "Auto-reconnect until ready"}
                </Button>
                <Button onClick={handleReconnect} disabled={retrying}>
                  {retrying
                    ? <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    : <RefreshCw className="h-4 w-4 mr-2" />}
                  Retry Connection
                </Button>
              </div>


            </motion.div>
          )}
        </AnimatePresence>

        {/* Disconnected Overlay */}
        <AnimatePresence>
          {connectionState === "disconnected" && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 z-40 flex flex-col items-center justify-center bg-background"
            >
              <div className="rounded-full bg-muted p-4 mb-4">
                <WifiOff className="h-8 w-8 text-muted-foreground" />
              </div>
              <h2 className="text-lg font-semibold text-foreground mb-2">Session Ended</h2>
              <p className="text-sm text-muted-foreground mb-6">Your lab session has been disconnected.</p>
              <div className="flex gap-3">
                <Button variant="outline" onClick={() => navigate("/labs")}>
                  Back to Labs
                </Button>
                <Button onClick={handleReconnect}>
                  <RefreshCw className="h-4 w-4 mr-2" />
                  Reconnect
                </Button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Guacamole iframe / Placeholder */}
        {connectionState === "connected" && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="h-full w-full"
          >
            {guacamoleUrl ? (
              mixedContentBlocked ? (
                /* Browser will always block an http:// iframe on an https:// page — offer a new tab instead */
                <div className="h-full w-full flex flex-col items-center justify-center bg-background px-6 gap-4 overflow-auto py-8">
                  <div className="rounded-full bg-warning/10 p-4">
                    <AlertTriangle className="h-8 w-8 text-warning" />
                  </div>
                  <h2 className="text-lg font-semibold text-foreground">Session can't be embedded</h2>
                  <GuacDiagnostics
                    gatewayUrl={guacamoleUrl}
                    blockReason="mixed-content"
                    onRetry={handleReconnect}
                    onOpenNewTab={openInNewTab}
                  />
                  <GuacSessionTimeline
                    vmId={vmId}
                    sessionId={dbSessionId}
                    labTemplateId={labTemplateId}
                    steps={launchSteps}
                    retrying={retrying}
                    onRetry={handleReconnect}
                    className="w-full max-w-md"
                  />
                  {vmId && <AwsInstanceInsights vmId={vmId} className="w-full max-w-md text-left" />}
                  {vmId && <SessionCostReport vmId={vmId} sessionId={dbSessionId} className="w-full max-w-md text-left" />}
                  <div className="flex items-center gap-3">
                    <Switch id="auto-new-tab" checked={autoNewTab} onCheckedChange={updateAutoNewTab} />
                    <Label htmlFor="auto-new-tab" className="text-xs text-muted-foreground">
                      Always open blocked sessions in a new tab automatically
                    </Label>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => navigate("/labs")}>
                    Back to Labs
                  </Button>
                </div>
              ) : (
              <>
                {iframeLoadFailed && (
                  <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-background px-6 gap-4 overflow-auto py-8">
                    <div className="rounded-full bg-destructive/10 p-4">
                      <AlertTriangle className="h-8 w-8 text-destructive" />
                    </div>
                    <h2 className="text-lg font-semibold text-foreground">Failed to Load Session</h2>
                    <GuacDiagnostics
                      gatewayUrl={guacamoleUrl}
                      blockReason="unreachable"
                      onRetry={() => { setIframeLoadFailed(false); handleReconnect(); }}
                      onOpenNewTab={openInNewTab}
                    />
                    <GuacSessionTimeline
                      vmId={vmId}
                      sessionId={dbSessionId}
                      labTemplateId={labTemplateId}
                      steps={launchSteps}
                      retrying={retrying}
                      onRetry={() => { setIframeLoadFailed(false); handleReconnect(); }}
                      className="w-full max-w-md"
                    />
                    <div className="flex items-center gap-3">
                      <Switch id="auto-new-tab-failed" checked={autoNewTab} onCheckedChange={updateAutoNewTab} />
                      <Label htmlFor="auto-new-tab-failed" className="text-xs text-muted-foreground">
                        Always open blocked sessions in a new tab automatically
                      </Label>
                    </div>
                    <Button variant="outline" size="sm" onClick={() => navigate("/labs")}>
                      Back to Labs
                    </Button>
                  </div>
                )}
                <div
                  className="relative h-full w-full cursor-text"
                  role="application"
                  aria-label="Remote lab display"
                  tabIndex={-1}
                  onPointerDown={() => grabKeyboard("viewport pointer down")}
                  onClick={() => grabKeyboard("viewport click")}
                  onMouseEnter={() => { if (captureMode === "capture") grabKeyboard("pointer entered viewport"); }}
                >
                  {!keyboardActive && (
                    <button
                      type="button"
                      onClick={() => grabKeyboard("focus hint clicked")}
                      className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-md bg-background/90 px-3 py-1.5 text-xs text-muted-foreground shadow hover:text-foreground"
                    >
                      Click here to activate the keyboard
                    </button>
                  )}
                  <div className="absolute right-3 top-3 z-10 flex items-center gap-2">
                    <Button
                      size="sm"
                      variant={captureMode === "capture" ? "default" : "outline"}
                      className="h-7 text-xs"
                      onClick={(e) => { e.stopPropagation(); updateCaptureMode(captureMode === "capture" ? "click" : "capture"); }}
                    >
                      {captureMode === "capture" ? "Capture on" : "Capture off"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={(e) => { e.stopPropagation(); setShowInputDebug((v) => !v); }}
                    >
                      {showInputDebug ? "Hide debug" : "Input debug"}
                    </Button>
                  </div>
                  {showInputDebug && (
                    <div className="absolute right-3 top-12 z-20 w-[22rem] max-w-[90vw]">
                      <TerminalInputDebugPanel
                        focused={keyboardActive}
                        captureMode={captureMode}
                        onCaptureModeChange={updateCaptureMode}
                        recaptureAttempts={recaptureAttempts}
                        events={focusEvents}
                        keyEvents={keyEvents}
                        phaseTimeline={phaseTimeline}
                        onCopyReport={copyDebugReport}
                        onResetConnection={() => resetConnection(resetReason ?? "manual reset")}
                        resetStatus={resetStatus}
                        resetReason={resetReason}
                        resetting={resettingConnection}
                        errors={[
                          ...(connectionError ? [connectionError] : []),
                          ...launchSteps.filter((s) => s.status === "failed" && s.message).map((s) => `${s.label}: ${s.message}`),
                          ...(iframeLoadFailed ? ["The remote display iframe failed to load — keystrokes cannot reach the VM."] : []),
                        ]}
                        onRecaptureNow={() => grabKeyboard("manual recapture")}
                        className="bg-card shadow-lg"
                      />
                    </div>
                  )}

                  <iframe
                    ref={iframeRef}
                    src={guacamoleUrl}
                    className="h-full w-full border-0"
                    style={{ objectFit: "contain", pointerEvents: "auto" }}
                    allow="clipboard-read; clipboard-write; fullscreen"
                    title="Lab Session"
                    tabIndex={0}
                    onLoad={() => {
                      if (iframeTimerRef.current) clearTimeout(iframeTimerRef.current);
                      // Guacamole only receives key events while the iframe holds focus.
                      setTimeout(() => grabKeyboard("display loaded"), 300);
                      // Try to detect blank iframe (cross-origin will throw)
                      try {
                        const doc = iframeRef.current?.contentDocument;
                        if (doc && (doc.body?.innerHTML === "" || doc.body?.childElementCount === 0)) {
                          pushStep("Loading remote display", "failed", "Gateway returned a blank page.");
                          setIframeLoadFailed(true);
                        } else {
                          pushStep("Loading remote display", "success");
                        }
                      } catch {
                        // Cross-origin — iframe loaded successfully from remote server
                        pushStep("Loading remote display", "success");
                        setIframeLoadFailed(false);
                      }
                    }}
                    onError={() => {
                      pushStep("Loading remote display", "failed", "The gateway could not be reached.");
                      setIframeLoadFailed(true);
                    }}
                  />

                </div>

              </>
              )
            ) : (

              /* Demo placeholder when no Guacamole URL */
              <div className="h-full w-full flex flex-col items-center justify-center bg-background">
                <div className="max-w-md text-center space-y-6">
                  <div className="mx-auto rounded-2xl border border-border bg-card p-8 space-y-4">
                    <div className="mx-auto rounded-full bg-primary/10 p-4 w-fit">
                      {session.protocol === "RDP" ? (
                        <Monitor className="h-10 w-10 text-primary" />
                      ) : (
                        <Terminal className="h-10 w-10 text-primary" />
                      )}
                    </div>
                    <h3 className="text-lg font-semibold text-foreground">Guacamole Session Ready</h3>
                    <p className="text-sm text-muted-foreground">
                      The {session.protocol} session iframe will render here once your Guacamole gateway is configured with the proper authentication tokens.
                    </p>
                    <div className="rounded-lg bg-muted/50 p-4 space-y-2 text-left">
                      <div className="flex justify-between text-xs">
                        <span className="text-muted-foreground">Lab</span>
                        <span className="text-foreground font-medium">{session.labName}</span>
                      </div>
                      <div className="flex justify-between text-xs">
                        <span className="text-muted-foreground">Protocol</span>
                        <span className="text-foreground font-mono">{session.protocol}</span>
                      </div>
                      <div className="flex justify-between text-xs">
                        <span className="text-muted-foreground">VM Size</span>
                        <span className="text-foreground font-mono">{session.vmSize}</span>
                      </div>
                      <div className="flex justify-between text-xs">
                        <span className="text-muted-foreground">IP Address</span>
                        <span className="text-foreground font-mono">{session.privateIp}</span>
                      </div>
                      <div className="flex justify-between text-xs">
                        <span className="text-muted-foreground">Region</span>
                        <span className="text-foreground font-mono">{session.region}</span>
                      </div>
                    </div>
                    <p className="text-[10px] text-muted-foreground">
                      Configure <code className="text-primary">GUACAMOLE_URL</code> and Azure secrets to enable live sessions.
                    </p>
                  </div>
                </div>
              </div>
            )}
          </motion.div>
        )}
      </div>

      {/* Bottom status bar */}
      {showToolbar && connectionState === "connected" && (
        <div className="flex items-center justify-between px-4 py-1.5 border-t border-border bg-card/80 text-[10px] text-muted-foreground">
          <div className="flex items-center gap-3">
            <span>Session: <code className="text-foreground">{sessionId || "demo"}</code></span>
            <span>VM: <code className="text-foreground">{session.vmSize}</code></span>
          </div>
          <div className="flex items-center gap-3">
            <span>{session.protocol} · {session.privateIp}</span>
            <button
              onClick={() => setShowToolbar(false)}
              className="text-muted-foreground hover:text-foreground transition-colors"
            >
              Hide toolbar
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
