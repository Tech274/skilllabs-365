import { useEffect, useState, useCallback, useRef } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { motion } from "framer-motion";
import {
  Cloud, Clock, CreditCard, Calendar, ArrowLeft, Loader2, ExternalLink,
  RefreshCw, AlertCircle, CheckCircle2, Copy, KeyRound, LogOut, Timer, Eye, EyeOff, ShieldCheck, FileDown,
} from "lucide-react";
import { downloadAccessInstructions } from "@/lib/access-instructions-pdf";
import { edgeErrorMessage } from "@/lib/edge-error";
import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { RequestAccessDialog } from "@/components/RequestAccessDialog";
import { CloudCredentialChecklist } from "@/components/CloudCredentialChecklist";
import { LabGuideSection } from "@/components/LabGuideSection";
import { CloudLabDesktopCard } from "@/components/CloudLabDesktopCard";

import { loadPendingLabRequest, savePendingLabRequest, clearPendingLabRequest, type PendingLabRequest } from "@/lib/lab-session-context";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";
import {
  ACTIVE_CLOUD_PROVIDERS, PROVIDER_META, SESSION_STATUS_STYLE, formatDuration, formatCredit,
  type AccessTemplate, type AccessSession, type CloudProvider,
  gcpReadinessFromCreateError,
} from "@/lib/cloud-access";

interface Readiness {
  ready: boolean;
  provider: string;
  blockers: { field: string; message: string }[];
  warnings: { field: string; message: string }[];
}

export default function UserCloudAccess() {
  const { id } = useParams<{ id?: string }>();
  return id ? <TemplateView id={id} /> : <CatalogueView />;
}

function CatalogueView() {
  const navigate = useNavigate();
  const [templates, setTemplates] = useState<AccessTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [requestOpen, setRequestOpen] = useState(false);

  useEffect(() => {
    (async () => {
      const { data } = await supabase
        .from("access_templates")
        .select("*")
        .eq("status", "published")
        .order("created_at", { ascending: false });
      setTemplates((data || []).filter((template) =>
        ACTIVE_CLOUD_PROVIDERS.some((provider) => provider === template.provider),
      ));
      setLoading(false);
    })();
  }, []);

  return (
    <DashboardLayout>
      <div className="px-3 sm:px-4 py-4 sm:py-6 space-y-6 max-w-[1600px] mx-auto w-full">
        <header>
          <h1 className="text-2xl font-semibold text-foreground">Cloud Access</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Open a template, generate temporary session credentials, and connect to the cloud console.
          </p>
          <ol className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-xs text-muted-foreground">
            {[
              "Pick a cloud access template",
              "Generate your temporary credentials",
              "Connect to the cloud console",
              "Finish before the timer ends",
            ].map((step, i) => (
              <li key={step} className="rounded-lg border border-border bg-card/40 px-3 py-2 flex items-start gap-2">
                <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[10px] font-semibold text-primary">
                  {i + 1}
                </span>
                {step}
              </li>
            ))}
          </ol>
        </header>

        <RequestAccessDialog open={requestOpen} onOpenChange={setRequestOpen} only="cloud_access" />

        {loading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {[...Array(3)].map((_, i) => <div key={i} className="h-48 rounded-xl border border-border bg-card/40 animate-pulse" />)}
          </div>
        ) : templates.length === 0 ? (
          <EmptyState
            icon={Cloud}
            title="No cloud access yet"
            description="You don't have any published cloud access templates assigned to you. Request access below and an administrator will review it."
            action={<Button onClick={() => setRequestOpen(true)}>Request Cloud Access</Button>}
          />
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {templates.map((t, idx) => {
              const meta = PROVIDER_META[t.provider as CloudProvider];
              return (
                <motion.div
                  key={t.id}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: idx * 0.03 }}
                  onClick={() => navigate(`/cloud-access/${t.id}`)}
                  className="rounded-xl border border-border bg-card hover:border-primary/40 cursor-pointer overflow-hidden transition-all"
                >
                  <div className={`p-4 ${meta.bg} border-b border-border`}>
                    <span className={`text-xs font-mono font-semibold uppercase tracking-wider ${meta.color}`}>{meta.label}</span>
                    <h3 className="mt-1 text-lg font-semibold text-foreground">{t.name}</h3>
                  </div>
                  <div className="p-4 space-y-2 text-xs text-muted-foreground">
                    <p className="line-clamp-2 min-h-[2rem]">{t.description || meta.tagline}</p>
                    <div className="flex items-center gap-3 pt-2">
                      <span className="flex items-center gap-1"><Clock className="h-3 w-3" /> {t.validity_days}d</span>
                      <span className="flex items-center gap-1"><Calendar className="h-3 w-3" /> {formatDuration(t.session_duration_minutes)}</span>
                      <span className="flex items-center gap-1"><CreditCard className="h-3 w-3" /> {formatCredit(t.credit_limit)}</span>
                    </div>
                  </div>
                </motion.div>
              );
            })}
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}

const ACTIVE_STATUSES = ["created", "active"];

function TemplateView({ id }: { id: string }) {
  const navigate = useNavigate();
  const [tpl, setTpl] = useState<AccessTemplate | null>(null);
  const [session, setSession] = useState<AccessSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"generate" | "refresh" | "end" | null>(null);
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  /** When the last readiness poll completed — drives the retry countdown. */
  const [lastCheckAt, setLastCheckAt] = useState<number>(() => Date.now());
  const [reconnecting, setReconnecting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [pending, setPending] = useState<PendingLabRequest | null>(() => loadPendingLabRequest(id));
  const autoResumedRef = useRef(false);

  const [lastMint, setLastMint] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const remintingRef = useRef(false);

  const fetchTpl = useCallback(async () => {
    setLoading(true);
    const [tplRes, sRes] = await Promise.all([
      supabase.from("access_templates").select("*").eq("id", id).maybeSingle(),
      // Latest session of any status: a terminal row still tells the learner
      // whether their credentials were revoked, expired or signed out.
      supabase.from("access_sessions").select("*").eq("template_id", id).order("started_at", { ascending: false }).limit(1).maybeSingle(),
    ]);
    setTpl(tplRes.data || null);
    setSession(sRes.data || null);
    setLoading(false);
  }, [id]);

  useEffect(() => { fetchTpl(); }, [fetchTpl]);

  useEffect(() => {
    tickRef.current = setInterval(() => setNow(Date.now()), 1000);
    return () => { if (tickRef.current) clearInterval(tickRef.current); };
  }, []);

  /**
   * Automatic re-mint on reconnect: whenever the learner comes back to a live
   * session (page load, tab focus) the server re-issues short-lived credentials
   * if they are close to expiry, and revokes them outright if the timer is done.
   */
  const reconnect = useCallback(async () => {
    if (!session || !ACTIVE_STATUSES.includes(session.status)) return;
    if (remintingRef.current) return;
    remintingRef.current = true;
    setReconnecting(true);
    try {
      const { data, error } = await supabase.functions.invoke("cloud-access-session", {
        body: { action: "reconnect", session_id: session.id },
      });
      if (error) throw error;
      if (data?.session) setSession(data.session);
      if (data?.remint) {
        setLastMint(Date.now());
        toast({ title: "Credentials re-issued", description: "Fresh temporary credentials were minted for this session." });
      }
      if (data?.revoked) toast({ title: "Session expired", description: "Cloud credentials were revoked.", variant: "destructive" });
    } catch {
      /* silent: the timer and server-side sweeper remain authoritative */
    } finally {
      remintingRef.current = false;
      setReconnecting(false);
    }
  }, [session]);

  useEffect(() => {
    if (!session || !ACTIVE_STATUSES.includes(session.status)) return;
    reconnect();
    const onVisible = () => { if (document.visibilityState === "visible") reconnect(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id, session?.status]);

  // Auto-mark expired client-side; backend cleanup is authoritative
  useEffect(() => {
    if (!session || session.status !== "active") return;
    const remaining = new Date(session.expires_at).getTime() - now;
    if (remaining <= 0) reconnect().then(fetchTpl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now, session, fetchTpl]);

  const meta = tpl ? PROVIDER_META[tpl.provider as CloudProvider] : null;

  // Ask the server whether this template can actually mint credentials, so the
  // learner sees "not configured yet" instead of a failed Generate Link.
  const checkReadiness = useCallback(async (): Promise<Readiness | null> => {
    if (!id) return null;
    // Dedicated readiness endpoint first; fall back to the session function
    // so an older deployment keeps working.
    let { data, error } = await supabase.functions.invoke("template-readiness", {
      body: { template_id: id },
    });
    if (error || !data) {
      ({ data, error } = await supabase.functions.invoke("cloud-access-session", {
        body: { action: "readiness", template_id: id },
      }));
    }
    if (error || !data) return null;
    const next = data as Readiness;
    setReadiness(next);
    setLastCheckAt(Date.now());
    if (!next.ready) {
      // Remember the pending request (and what blocked it) so a refresh or a
      // later "Try again" continues the same lab request.
      setPending(savePendingLabRequest(id, {
        provider: next.provider,
        blockedFields: next.blockers.map((b) => b.field),
      }));
    }
    return next;
  }, [id]);

  useEffect(() => { checkReadiness(); }, [checkReadiness]);

  // Live unblocking: when an admin marks the readiness block as fixed, the
  // backend inserts a `readiness_resolved` notification for every affected
  // learner. Subscribing means the panel flips to "ready" instantly instead of
  // waiting out the 20s poll.
  useEffect(() => {
    let cancelled = false;
    const channel = supabase
      .channel(`readiness-resolved-${id ?? "none"}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "notifications", filter: "type=eq.readiness_resolved" },
        () => {
          if (cancelled) return;
          toast({ title: "Cloud setup completed", description: "An admin finished the configuration — re-checking now…" });
          checkReadiness();
        },
      )
      .subscribe();
    return () => { cancelled = true; supabase.removeChannel(channel); };
  }, [id, checkReadiness]);

  // Instant push: `readiness-admin` broadcasts on `template-readiness:<id>` the
  // moment an admin edits a binding (e.g. gcp_access_method) or resolves a
  // block, so the learner's checklist updates without waiting for the poll.
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    const channel = supabase
      .channel(`template-readiness:${id}`)
      .on("broadcast", { event: "readiness_changed" }, (msg) => {
        if (cancelled) return;
        const ready = Boolean((msg?.payload as { ready?: boolean } | undefined)?.ready);
        toast({
          title: ready ? "Cloud setup completed" : "Cloud setup updated",
          description: ready
            ? "An admin finished the configuration — continuing your request…"
            : "An admin changed this lab's cloud configuration — re-checking…",
        });
        checkReadiness();
      })
      .subscribe();
    return () => { cancelled = true; supabase.removeChannel(channel); };
  }, [id, checkReadiness]);

  // While the admin is still finishing the bindings, keep re-checking quietly so
  // the screen unblocks itself as soon as the template becomes usable.
  useEffect(() => {
    if (!readiness || readiness.ready || (session && ACTIVE_STATUSES.includes(session.status))) return;
    const t = setInterval(() => { checkReadiness(); }, 20_000);
    return () => clearInterval(t);
  }, [readiness, session, checkReadiness]);

  /**
   * "Try again" after an admin fixes the template bindings: re-run the readiness
   * check against the same template/lab context and, if it now passes, mint the
   * session immediately without making the learner click twice.
   */
  const retryAfterFix = async () => {
    setRetrying(true);
    try {
      const next = await checkReadiness();
      if (!next) {
        toast({ title: "Couldn't check the lab", description: "Please try again in a moment.", variant: "destructive" });
        return;
      }
      if (!next.ready) {
        toast({
          title: "Still not ready",
          description: next.blockers[0]?.message ?? "The administrator hasn't finished configuring this lab.",
          variant: "destructive",
        });
        return;
      }
      toast({ title: "Lab is ready", description: "Continuing your original request…" });
      await callSession("create", "generate");
    } finally {
      setRetrying(false);
    }
  };



  /**
   * Auto-resume: the learner had a pending request for this template (saved
   * before they refreshed or navigated away). As soon as readiness passes and
   * no session is live, continue that same request without another click.
   */
  useEffect(() => {
    if (autoResumedRef.current) return;
    if (!pending || !readiness?.ready) return;
    if (session && ACTIVE_STATUSES.includes(session.status)) return;
    if (busy || retrying) return;
    autoResumedRef.current = true;
    toast({ title: "Resuming your lab request", description: "The administrator finished configuring this template." });
    callSession("create", "generate");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, readiness?.ready, session?.status]);

  const callSession = async (action: "create" | "refresh" | "end", busyKey: typeof busy) => {
    setBusy(busyKey);
    try {
      const body: Record<string, unknown> = { action };
      if (action === "create") {
        body.template_id = id;
        // Persist the intent up-front: if minting fails or the page is
        // refreshed mid-flight, the request survives and can be resumed.
        savePendingLabRequest(id, { templateName: tpl?.name ?? null, provider: tpl?.provider ?? null });
      }
      if ((action === "refresh" || action === "end") && session) body.session_id = session.id;
      const { data, error } = await supabase.functions.invoke("cloud-access-session", { body });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      if (action === "create" || action === "refresh") setLastMint(Date.now());
      await fetchTpl();
      if (action === "create") {
        clearPendingLabRequest(id);
        setPending(null);
        toast({ title: "Session created", description: "Click Connect to open the console." });
      }
      if (action === "refresh") toast({ title: "Credentials refreshed" });
      if (action === "end") toast({ title: "Session ended", description: "Cloud credentials were revoked." });
    } catch (e) {
      const description = await edgeErrorMessage(e, "Unknown error");
      // Legacy create-time GCP error → structured readiness blocker so the
      // checklist and Generate Link behave like a normal readiness block.
      const fallback = gcpReadinessFromCreateError(tpl?.provider, description);
      if (fallback) {
        setReadiness(fallback as unknown as Readiness);
        setLastCheckAt(Date.now());
        setPending(savePendingLabRequest(id, { provider: "gcp", blockedFields: ["gcp_access_method"] }));
      }
      toast({
        title: `Failed to ${action}`,
        description,
        variant: "destructive",
      });
    } finally {
      setBusy(null);
    }
  };

  if (loading) return <DashboardLayout><div className="p-8 text-sm text-muted-foreground">Loading...</div></DashboardLayout>;
  if (!tpl || !meta) return <DashboardLayout><div className="p-8"><EmptyState icon={Cloud} title="Not available" description="This template is not published or not assigned to you." /></div></DashboardLayout>;

  const isLive = !!session && ACTIVE_STATUSES.includes(session.status);
  const notReady = !!readiness && !readiness.ready;
  /** Seconds until the next automatic readiness poll (20s cadence). */
  const nextCheckIn = Math.max(0, 20 - Math.floor((now - lastCheckAt) / 1000));
  const remainingMs = isLive ? Math.max(0, new Date(session!.expires_at).getTime() - now) : 0;
  const mins = Math.floor(remainingMs / 60000);
  const secs = Math.floor((remainingMs % 60000) / 1000);
  const refreshWindow = !!session && session.status === "active" && remainingMs < 10 * 60 * 1000 && remainingMs > 0;
  const totalMs = tpl.session_duration_minutes * 60_000;
  const pctLeft = Math.max(0, Math.min(100, (remainingMs / totalMs) * 100));
  const revocationState: { label: string; tone: string; detail: string } = isLive
    ? remainingMs <= 0
      ? { label: "Revoking", tone: "text-warning border-warning/40 bg-warning/10", detail: "Timer reached zero — credentials are being withdrawn." }
      : { label: "Credentials live", tone: "text-success border-success/40 bg-success/10", detail: "Temporary credentials are valid and governed by the platform." }
    : session?.status === "completed"
    ? { label: "Revoked (signed out)", tone: "text-muted-foreground border-border bg-muted/20", detail: "You ended the session; cloud credentials were revoked." }
    : session?.status === "expired"
    ? { label: "Revoked (expired)", tone: "text-muted-foreground border-border bg-muted/20", detail: "The session timer ran out and credentials were revoked." }
    : session?.status === "revoked"
    ? { label: "Revoked", tone: "text-destructive border-destructive/40 bg-destructive/10", detail: "Access was revoked — by an administrator or because your lab VM stopped." }
    : { label: "No credentials", tone: "text-muted-foreground border-border bg-muted/20", detail: "Nothing is issued for this template right now." };


  return (
    <DashboardLayout>
      <div className="px-3 sm:px-4 py-4 sm:py-6 space-y-6 max-w-4xl mx-auto w-full">
        <button onClick={() => navigate("/cloud-access")} className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1">
          <ArrowLeft className="h-3 w-3" /> Cloud Access
        </button>

        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className={`rounded-xl border ${meta.bg} p-6`}>
          <span className={`text-xs font-mono font-semibold uppercase tracking-wider ${meta.color}`}>{meta.label}</span>
          <h1 className="text-2xl font-semibold text-foreground mt-1">{tpl.name}</h1>
          <p className="text-sm text-muted-foreground mt-2">{tpl.description || meta.tagline}</p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-5">
            <Stat icon={Clock} label="Validity" value={`${tpl.validity_days}d`} />
            <Stat icon={Calendar} label="Session" value={formatDuration(tpl.session_duration_minutes)} />
            <Stat icon={CreditCard} label="Credit" value={formatCredit(tpl.credit_limit)} />
            <Stat icon={Cloud} label="Region" value={tpl.region || "—"} />
          </div>
        </motion.div>

        {!meta.implemented && (
          <div className="rounded-xl border border-warning/30 bg-warning/5 p-4 flex items-start gap-3">
            <AlertCircle className="h-4 w-4 text-warning mt-0.5" />
            <div className="text-sm">
              <p className="font-medium text-warning">{meta.label} sessions coming soon</p>
              <p className="text-xs text-muted-foreground mt-1">Session generation for {meta.label} is not yet implemented.</p>
            </div>
          </div>
        )}

        {/* Session status: remaining time, last refresh, revocation state */}
        <div className="rounded-xl border border-border bg-card/60 p-4 space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              <ShieldCheck className="h-3.5 w-3.5" /> Session status
            </div>
            <Badge variant="outline" className={revocationState.tone}>{revocationState.label}</Badge>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div>
              <span className="text-muted-foreground">Remaining</span>
              <div className="font-mono text-base">
                {isLive ? `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}` : "—"}
              </div>
            </div>
            <div>
              <span className="text-muted-foreground">Last credential refresh</span>
              <div className="font-mono">
                {lastMint
                  ? new Date(lastMint).toLocaleTimeString()
                  : session?.refresh_count
                  ? `${session.refresh_count} re-mint(s)`
                  : session
                  ? new Date(session.started_at).toLocaleTimeString()
                  : "—"}
              </div>
            </div>
            <div>
              <span className="text-muted-foreground">Auto re-mint</span>
              <div className="font-mono flex items-center gap-1.5">
                {reconnecting ? <><Loader2 className="h-3 w-3 animate-spin" /> checking…</> : isLive ? "on reconnect" : "idle"}
              </div>
            </div>
          </div>
          {isLive && (
            <div className="h-1.5 w-full rounded-full bg-muted/40 overflow-hidden">
              <div className="h-full bg-primary transition-all" style={{ width: `${pctLeft}%` }} />
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">{revocationState.detail}</p>
        </div>

        {!isLive ? (
          <div className="space-y-4">
            <CloudCredentialChecklist
              provider={tpl.provider}
              blockers={readiness?.blockers ?? []}
              ready={!!readiness?.ready}
            />
            <div className="rounded-xl border border-border bg-card p-6 text-center">
              {notReady ? (
                <div className="mx-auto max-w-xl text-left space-y-3">
                  <div className="flex items-center gap-2 text-warning">
                    <AlertCircle className="h-4 w-4" />
                    <span className="text-sm font-semibold">This lab isn't ready yet</span>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    Your administrator still has to finish connecting this {meta.label} template to a cloud account,
                    so temporary credentials can't be issued right now. This page re-checks automatically — or use
                    <strong> Try again</strong> once they tell you it's fixed.
                  </p>
                  {pending && (
                    <p className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-primary">
                      Your request is saved. It resumes automatically once the administrator finishes the setup — even if
                      you close or refresh this page.
                    </p>
                  )}

                  <div className="rounded-lg border border-border bg-background/40 p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        What I need from my administrator
                      </p>
                      <span className="text-[11px] text-muted-foreground">
                        Re-checking in {nextCheckIn}s
                        {pending ? ` · attempt ${pending.attempts}` : ""}
                      </span>
                    </div>
                    <ul className="space-y-1.5 text-xs text-muted-foreground">
                      {readiness!.blockers.map((b) => (
                        <li key={`${b.field}-${b.message}`} className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2">
                          <span className="font-mono text-[10px] uppercase tracking-wider text-warning">{b.field}</span>
                          <span className="block mt-0.5">{b.message}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="text-[11px] text-muted-foreground">
                      Your administrator has already been notified with these exact items. Most binding fixes take a few
                      minutes — leave this page open and it will unblock itself.
                    </p>
                  </div>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground mb-4">
                  Click <strong>Generate Link</strong> to create a temporary session and obtain a federated console URL.
                </p>
              )}
              <div className={`flex flex-wrap items-center justify-center gap-2 ${notReady ? "mt-4" : ""}`}>
                <Button
                  onClick={() => callSession("create", "generate")}
                  disabled={busy === "generate" || retrying || !meta.implemented || notReady}
                  size="lg"
                >
                  {busy === "generate" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <CheckCircle2 className="h-4 w-4 mr-2" />}
                  Generate Link
                </Button>
                {notReady && (
                  <Button variant="outline" size="lg" onClick={retryAfterFix} disabled={retrying || busy === "generate"}>
                    {retrying ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}
                    Try again
                  </Button>
                )}
              </div>
            </div>
          </div>

        ) : session && (
          <div className="rounded-xl border border-border bg-card p-6 space-y-5">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div className="flex items-center gap-3">
                <Badge variant="outline" className={SESSION_STATUS_STYLE[session.status]}>{session.status}</Badge>
                <span className="text-xs text-muted-foreground">Session {session.id.slice(0, 8)}</span>
              </div>
              <div className="font-mono text-2xl tabular-nums">
                {String(mins).padStart(2, "0")}:{String(secs).padStart(2, "0")}
              </div>
            </div>


            {session.federated_url && session.status === "active" && (
              <Button asChild className="w-full" size="lg">
                <a href={session.federated_url} target="_blank" rel="noreferrer">
                  <ExternalLink className="h-4 w-4 mr-2" /> Connect to {meta.label} Console
                </a>
              </Button>
            )}

            {session.status === "active" && tpl.desktop_lab_template_id && (
              <CloudLabDesktopCard
                accessTemplateId={tpl.id}
                labTemplateId={tpl.desktop_lab_template_id}
                consoleUrl={session.federated_url}
              />
            )}



            {session.status === "active" && (
              <div className="rounded-lg border border-border/60 bg-background/40 p-4 space-y-2">
                <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <KeyRound className="h-3.5 w-3.5" /> Session access details
                </div>
                <CopyRow label="Sign-in link" value={session.federated_url || ""} />
                {Object.entries((session.scope ?? {}) as Record<string, unknown>)
                  .filter(([, v]) => typeof v === "string" || typeof v === "number")
                  .map(([k, v]) => (
                    <CopyRow
                      key={k}
                      label={k.replace(/_/g, " ")}
                      value={String(v)}
                      secret={SECRET_KEYS.includes(k)}
                    />
                  ))}
                <p className="pt-1 text-[11px] text-muted-foreground">
                  These credentials are issued and governed by the platform for this session only — they are revoked
                  automatically when the timer reaches zero or you end the session.
                </p>

              </div>
            )}

            {refreshWindow && (
              <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 p-3 text-xs text-warning">
                <Timer className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  Your session ends soon. Save your work{tpl.refresh_allowed ? " or refresh the credentials to extend it" : ""}.
                </span>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div><span className="text-muted-foreground">Started</span><div className="font-mono">{new Date(session.started_at).toLocaleTimeString()}</div></div>
              <div><span className="text-muted-foreground">Expires</span><div className="font-mono">{new Date(session.expires_at).toLocaleTimeString()}</div></div>
              <div><span className="text-muted-foreground">Refreshes</span><div className="font-mono">{session.refresh_count}</div></div>
              <div><span className="text-muted-foreground">Credit used</span><div className="font-mono">{formatCredit(session.credit_consumed)}</div></div>
            </div>

            {session.error_message && (
              <div className="text-xs text-destructive bg-destructive/5 border border-destructive/30 rounded p-2 font-mono">
                {session.error_message}
              </div>
            )}

            <div className="flex gap-2 pt-2 border-t border-border">
              {tpl.refresh_allowed && refreshWindow && (
                <Button variant="outline" onClick={() => callSession("refresh", "refresh")} disabled={busy === "refresh"}>
                  {busy === "refresh" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}
                  Refresh Credentials
                </Button>
              )}
              <Button
                variant="outline"
                onClick={() =>
                  downloadAccessInstructions({ template: tpl, session, providerLabel: meta.label })
                }
              >
                <FileDown className="h-4 w-4 mr-2" /> Download access instructions
              </Button>
              <Button variant="destructive" onClick={() => callSession("end", "end")} disabled={busy === "end"} className="ml-auto">
                {busy === "end" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <LogOut className="h-4 w-4 mr-2" />}
                Sign out & end session
              </Button>
            </div>
          </div>
        )}

        <LabGuideSection accessTemplateId={tpl.id} />
      </div>
    </DashboardLayout>
  );
}

const SECRET_KEYS = ["secret_access_key", "session_token", "access_token", "password"];

function CopyRow({ label, value, secret = false }: { label: string; value: string; secret?: boolean }) {
  const [revealed, setRevealed] = useState(false);
  if (!value) return null;
  const shown = secret && !revealed ? "•".repeat(Math.min(value.length, 40)) : value;
  return (
    <div className="flex items-center gap-2">
      <span className="w-32 shrink-0 text-[11px] uppercase tracking-wider text-muted-foreground">{label}</span>
      <code className="flex-1 truncate rounded bg-muted/40 px-2 py-1 font-mono text-[11px]">{shown}</code>
      {secret && (
        <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setRevealed((r) => !r)}>
          {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
        </Button>
      )}
      <Button
        size="icon"
        variant="ghost"
        className="h-7 w-7"
        onClick={() => {
          navigator.clipboard.writeText(value);
          toast({ title: `Copied ${label}` });
        }}
      >
        <Copy className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}


function Stat({ icon: Icon, label, value }: { icon: typeof Clock; label: string; value: string }) {
  return (
    <div className="rounded-lg bg-background/40 border border-border/40 px-3 py-2">
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground uppercase tracking-wider">
        <Icon className="h-3 w-3" /> {label}
      </div>
      <div className="text-base font-semibold text-foreground mt-0.5">{value}</div>
    </div>
  );
}
