import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Info, Loader2, RefreshCw, Star, TimerReset } from "lucide-react";

import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { toast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { WorkspaceCredentialActivity } from "@/components/WorkspaceCredentialActivity";
import {
  buildWorkspaceEmail, DEFAULT_WORKSPACE_EMAIL_DOMAIN, workspaceIcon,
} from "@/lib/workspaces";
import {
  buildUsername, CREDENTIAL_TTL_MINUTES, expiryFromNow, formatCountdown, generatePassword,
  isExpired, msRemaining, type CredentialEventType, type WorkspaceCredential,
} from "@/lib/workspace-credentials";
import type { Tables } from "@/integrations/supabase/types";

export type Workspace = Tables<"platform_applications">;

/** Reads the admin-configured workspace email domain (falls back to the default). */
export function useWorkspaceEmailDomain() {
  const [domain, setDomain] = useState(DEFAULT_WORKSPACE_EMAIL_DOMAIN);
  useEffect(() => {
    let cancelled = false;
    supabase
      .from("platform_settings")
      .select("value")
      .eq("key", "workspace_email_domain")
      .maybeSingle()
      .then(({ data }) => {
        const value = typeof data?.value === "string" ? data.value : null;
        if (!cancelled && value) setDomain(value);
      });
    return () => { cancelled = true; };
  }, []);
  return domain;
}

async function recordLaunch(params: {
  userId: string;
  workspace: Workspace;
  url: string;
  launchType: "direct" | "trial_signup";
  generatedEmail: string | null;
}) {
  const { userId, workspace, url, launchType, generatedEmail } = params;
  await supabase.from("platform_application_launch_events").insert({
    user_id: userId,
    workspace_id: workspace.id,
    workspace_name: workspace.name,
    launch_url: url,
    launch_type: launchType,
    generated_email: generatedEmail,
  });
  if (generatedEmail) {
    // The edge function owns trial identity records so the mailbox alias can be
    // provisioned (Microsoft 365 / AWS SES) and its outcome recorded for audits.
    const { error } = await supabase.functions.invoke("workspace-alias", {
      body: { workspace_id: workspace.id, email: generatedEmail },
    });
    if (error) {
      toast({
        title: "Workspace email not provisioned",
        description: "The alias was generated but automatic mailbox provisioning failed. An admin has been notified.",
        variant: "destructive",
      });
    }
  }
}

/**
 * Issues, refreshes and audits the learner's temporary credentials for a workspace.
 * A credential is auto-issued when none exists or the stored one already expired.
 */
function useWorkspaceCredentials(workspace: Workspace | null, learnerIdentity: string) {
  const { user } = useAuth();
  const [credential, setCredential] = useState<WorkspaceCredential | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const expiredLogged = useRef<string | null>(null);
  const [activityKey, setActivityKey] = useState(0);

  const logEvent = useCallback(async (
    eventType: CredentialEventType,
    credentialId: string | null,
    detail: Record<string, unknown> = {},
  ) => {
    if (!user || !workspace) return;
    await supabase.from("workspace_credential_events").insert({
      user_id: user.id,
      workspace_id: workspace.id,
      workspace_name: workspace.name,
      credential_id: credentialId,
      event_type: eventType,
      detail: detail as Tables<"workspace_credential_events">["detail"],
    });
    setActivityKey((k) => k + 1);
  }, [user, workspace]);

  const issue = useCallback(async (reason: "issued" | "regenerated") => {
    if (!user || !workspace) return;
    setBusy(true);
    const row = {
      user_id: user.id,
      workspace_id: workspace.id,
      username: buildUsername(learnerIdentity, workspace.slug),
      password: generatePassword(),
      issued_at: new Date().toISOString(),
      expires_at: expiryFromNow(),
    };
    const { data, error } = await supabase
      .from("workspace_credentials")
      .upsert(row, { onConflict: "user_id,workspace_id" })
      .select("id, workspace_id, username, password, issued_at, expires_at, regenerated_count")
      .single();
    setBusy(false);
    if (error || !data) {
      toast({
        title: "Could not issue credentials",
        description: error?.message ?? "Please try again.",
        variant: "destructive",
      });
      return;
    }
    setCredential(data as WorkspaceCredential);
    expiredLogged.current = null;
    await logEvent(reason, data.id, { expires_at: data.expires_at, ttl_minutes: CREDENTIAL_TTL_MINUTES });
    if (reason === "regenerated") {
      toast({ title: "Credentials regenerated", description: `Valid for ${CREDENTIAL_TTL_MINUTES} minutes.` });
    }
  }, [user, workspace, learnerIdentity, logEvent]);

  // Load (or auto-issue) whenever the dialog targets a workspace.
  useEffect(() => {
    let cancelled = false;
    if (!workspace || !user) { setCredential(null); return; }
    setBusy(true);
    supabase
      .from("workspace_credentials")
      .select("id, workspace_id, username, password, issued_at, expires_at, regenerated_count")
      .eq("user_id", user.id)
      .eq("workspace_id", workspace.id)
      .maybeSingle()
      .then(({ data }) => {
        if (cancelled) return;
        setBusy(false);
        if (data && !isExpired(data.expires_at)) {
          setCredential(data as WorkspaceCredential);
        } else {
          setCredential(null);
          void issue("issued");
        }
      });
    return () => { cancelled = true; };
    // `issue` is stable per workspace/user pair.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace?.id, user?.id]);

  // Live countdown ticker.
  useEffect(() => {
    if (!credential) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [credential]);

  const remaining = msRemaining(credential?.expires_at, now);
  const expired = Boolean(credential) && remaining <= 0;

  // Audit the moment credentials lapse, exactly once per credential.
  useEffect(() => {
    if (!expired || !credential || expiredLogged.current === credential.id) return;
    expiredLogged.current = credential.id;
    void logEvent("expired", credential.id, { expires_at: credential.expires_at });
  }, [expired, credential, logEvent]);

  return {
    credential, busy, remaining, expired, activityKey,
    regenerate: () => issue("regenerated"),
    logEvent,
  };
}

/** Single labelled value with a copy-to-clipboard button. */
function CopyRow({ label, value, disabled, onCopied }: {
  label: string;
  value: string;
  disabled?: boolean;
  onCopied?: (label: string) => void;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    if (disabled) return;
    await navigator.clipboard.writeText(value);
    setCopied(true);
    onCopied?.(label);
    toast({ title: "Copied", description: `${label} copied to clipboard.` });
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="rounded-md border border-border bg-muted/40 p-3">
      <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">{label}</p>
      <div className="flex items-center gap-2">
        <code className={`flex-1 truncate text-sm font-mono ${disabled ? "text-muted-foreground line-through" : "text-foreground"}`}>
          {value}
        </code>
        <Button
          variant="ghost" size="icon" className="h-7 w-7"
          onClick={copy} disabled={disabled} aria-label={`Copy ${label}`}
        >
          {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
        </Button>
      </div>
    </div>
  );
}

export function useWorkspaceLauncher(domain: string) {
  const { user } = useAuth();
  const [active, setActive] = useState<Workspace | null>(null);

  const learnerIdentity = user?.email ?? user?.id ?? "learner";
  const creds = useWorkspaceCredentials(active, learnerIdentity);

  const open = useCallback((workspace: Workspace) => {
    setActive(workspace);
  }, []);

  const launch = useCallback(async (workspace: Workspace) => {
    const url = workspace.launch_url;
    const email = workspace.workspace_email_enabled
      ? buildWorkspaceEmail(learnerIdentity, workspace.slug, domain)
      : null;
    window.open(url, "_blank", "noopener,noreferrer");
    await creds.logEvent("opened", creds.credential?.id ?? null, { launch_url: url });
    if (user) {
      await recordLaunch({
        userId: user.id, workspace, url,
        launchType: "direct", generatedEmail: email,
      });
    }
    setActive(null);
  }, [domain, learnerIdentity, user, creds]);

  const dialog = (
    <WorkspaceCredentialsDialog
      workspace={active}
      email={active?.workspace_email_enabled
        ? buildWorkspaceEmail(learnerIdentity, active.slug, domain)
        : null}
      credentials={creds}
      onOpenChange={(next) => { if (!next) setActive(null); }}
      onLaunch={launch}
    />
  );

  return { open, dialog };
}

function WorkspaceCredentialsDialog({ workspace, email, credentials, onOpenChange, onLaunch }: {
  workspace: Workspace | null;
  email: string | null;
  credentials: ReturnType<typeof useWorkspaceCredentials>;
  onOpenChange: (open: boolean) => void;
  onLaunch: (workspace: Workspace) => void;
}) {
  const { credential, busy, remaining, expired, activityKey, regenerate, logEvent } = credentials;
  const locked = expired || !credential;

  const onCopied = (field: string) =>
    void logEvent("copied", credential?.id ?? null, { field });

  return (
    <Dialog open={Boolean(workspace)} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {workspace?.name}
            {credential && (
              <Badge
                variant="outline"
                className={expired
                  ? "border-destructive/40 text-destructive"
                  : "border-primary/40 text-primary"}
              >
                <TimerReset className="h-3 w-3 mr-1" />
                {expired ? "Expired" : `Expires in ${formatCountdown(remaining)}`}
              </Badge>
            )}
          </DialogTitle>
          <DialogDescription>
            {expired
              ? "These credentials have expired. Copying and regeneration are disabled — reopen this workspace to get a fresh set."
              : "Copy the credentials below and sign in directly — no separate signup needed."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {workspace?.description && (
            <p className="text-xs text-muted-foreground">{workspace.description}</p>
          )}
          {busy && !credential && (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Issuing credentials…
            </p>
          )}
          {email && <CopyRow label="Workspace email" value={email} disabled={locked} onCopied={onCopied} />}
          <CopyRow
            label="Username"
            value={credential?.username ?? workspace?.username_placeholder ?? ""}
            disabled={locked}
            onCopied={onCopied}
          />
          <CopyRow
            label="Password"
            value={credential?.password ?? workspace?.password_placeholder ?? ""}
            disabled={locked}
            onCopied={onCopied}
          />
          {workspace?.access_note && (
            <p className="text-[11px] text-warning">{workspace.access_note}</p>
          )}
          {workspace?.login_binding_note && (
            <p className="flex gap-2 text-xs text-muted-foreground">
              <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>{workspace.login_binding_note}</span>
            </p>
          )}

          {workspace && (
            <div className="pt-1">
              <WorkspaceCredentialActivity key={activityKey} workspaceId={workspace.id} limit={6} />
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Close</Button>
          <Button
            variant="outline"
            onClick={() => void regenerate()}
            disabled={locked || busy}
            title={expired ? "Expired credentials cannot be regenerated" : undefined}
          >
            {busy ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}
            Regenerate credentials
          </Button>
          <Button onClick={() => workspace && onLaunch(workspace)} disabled={locked}>
            <ExternalLink className="h-4 w-4 mr-2" /> Open Workspace
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function WorkspaceTile({ workspace, onOpen, compact, isFavorite, onToggleFavorite }: {
  workspace: Workspace;
  onOpen: (workspace: Workspace) => void;
  compact?: boolean;
  isFavorite?: boolean;
  onToggleFavorite?: (workspaceId: string) => void;
}) {
  const Icon = useMemo(() => workspaceIcon(workspace.category), [workspace.category]);

  return (
    <Card
      role="button"
      tabIndex={0}
      aria-label={`Open ${workspace.name} credentials`}
      onClick={() => onOpen(workspace)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(workspace); }
      }}
      className="rounded-md p-3 flex flex-col gap-2 cursor-pointer hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors"
    >
      <div className="flex items-start gap-2">
        <div
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold"
          style={{ backgroundColor: `${workspace.icon_color}1f`, color: workspace.icon_color }}
          aria-hidden
        >
          <Icon className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground truncate">{workspace.name}</p>
          <p className="text-[11px] text-muted-foreground truncate">{workspace.category}</p>
        </div>
        {onToggleFavorite && (
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            aria-label={isFavorite ? `Remove ${workspace.name} from favorites` : `Add ${workspace.name} to favorites`}
            aria-pressed={Boolean(isFavorite)}
            onClick={(e) => { e.stopPropagation(); onToggleFavorite(workspace.id); }}
          >
            <Star className={`h-3.5 w-3.5 ${isFavorite ? "fill-warning text-warning" : "text-muted-foreground"}`} />
          </Button>
        )}
        {workspace.status === "inactive" && <Badge variant="outline" className="text-[10px]">Inactive</Badge>}
      </div>

      {!compact && (
        <>
          <p className="text-xs text-muted-foreground line-clamp-2">{workspace.description}</p>
          {workspace.access_note && (
            <p className="text-[11px] text-warning">{workspace.access_note}</p>
          )}
          <div className="text-[11px] text-muted-foreground space-y-0.5">
            <p className="truncate">Temporary login issued on open</p>
            <p className="truncate">Valid for {CREDENTIAL_TTL_MINUTES} minutes</p>
          </div>
        </>
      )}
      <Button
        size="sm"
        className="mt-auto h-8 text-xs"
        onClick={(e) => { e.stopPropagation(); onOpen(workspace); }}
      >
        View Login
        <ExternalLink className="h-3.5 w-3.5 ml-1.5" />
      </Button>
    </Card>
  );
}
