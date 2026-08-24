import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Copy, ExternalLink, Info, Star } from "lucide-react";

import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { toast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  buildWorkspaceEmail, DEFAULT_WORKSPACE_EMAIL_DOMAIN, workspaceIcon,
} from "@/lib/workspaces";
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


export function useWorkspaceLauncher(domain: string) {
  const { user } = useAuth();
  const [trialWorkspace, setTrialWorkspace] = useState<Workspace | null>(null);

  const learnerIdentity = user?.email ?? user?.id ?? "learner";

  const open = useCallback((workspace: Workspace) => {
    if (workspace.workspace_email_enabled) {
      setTrialWorkspace(workspace);
      return;
    }
    window.open(workspace.launch_url, "_blank", "noopener,noreferrer");
    if (user) {
      void recordLaunch({
        userId: user.id, workspace, url: workspace.launch_url,
        launchType: "direct", generatedEmail: null,
      });
    }
  }, [user]);

  const confirmTrial = useCallback(async (workspace: Workspace) => {
    const url = workspace.trial_signup_url || workspace.launch_url;
    const email = buildWorkspaceEmail(learnerIdentity, workspace.slug, domain);
    window.open(url, "_blank", "noopener,noreferrer");
    if (user) {
      await recordLaunch({
        userId: user.id, workspace, url, launchType: "trial_signup", generatedEmail: email,
      });
    }
    setTrialWorkspace(null);
  }, [domain, learnerIdentity, user]);

  const dialog = (
    <WorkspaceTrialDialog
      workspace={trialWorkspace}
      email={trialWorkspace ? buildWorkspaceEmail(learnerIdentity, trialWorkspace.slug, domain) : ""}
      onOpenChange={(next) => { if (!next) setTrialWorkspace(null); }}
      onConfirm={confirmTrial}
    />
  );

  return { open, dialog };
}

function WorkspaceTrialDialog({ workspace, email, onOpenChange, onConfirm }: {
  workspace: Workspace | null;
  email: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: (workspace: Workspace) => void;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await navigator.clipboard.writeText(email);
    setCopied(true);
    toast({ title: "Copied", description: "Workspace email copied to clipboard." });
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Dialog open={Boolean(workspace)} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Start trial — {workspace?.name}</DialogTitle>
          <DialogDescription>
            Use this workspace email when signing up so the account stays bound to your learner profile.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="rounded-md border border-border bg-muted/40 p-3">
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">Workspace email</p>
            <div className="flex items-center gap-2">
              <code className="flex-1 truncate text-sm font-mono text-foreground">{email}</code>
              <Button variant="ghost" size="icon" className="h-7 w-7" onClick={copy} aria-label="Copy workspace email">
                {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
              </Button>
            </div>
          </div>
          <div className="grid gap-2 text-xs">
            <div className="rounded-md border border-border p-2">
              <p className="text-muted-foreground">Username</p>
              <p className="text-foreground">{workspace?.username_placeholder}</p>
            </div>
            <div className="rounded-md border border-border p-2">
              <p className="text-muted-foreground">Password</p>
              <p className="text-foreground">{workspace?.password_placeholder}</p>
            </div>
          </div>
          {workspace?.login_binding_note && (
            <p className="flex gap-2 text-xs text-muted-foreground">
              <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>{workspace.login_binding_note}</span>
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={() => workspace && onConfirm(workspace)}>
            <ExternalLink className="h-4 w-4 mr-2" /> Open Signup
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
    <Card className="rounded-md p-3 flex flex-col gap-2 hover:border-primary/40 transition-colors">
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
            onClick={() => onToggleFavorite(workspace.id)}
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
            <p className="truncate">User: {workspace.username_placeholder}</p>
            <p className="truncate">Pass: {workspace.password_placeholder}</p>
          </div>
        </>
      )}
      <Button size="sm" className="mt-auto h-8 text-xs" onClick={() => onOpen(workspace)}>
        {workspace.workspace_email_enabled ? "Start Trial" : "Open"}
        <ExternalLink className="h-3.5 w-3.5 ml-1.5" />
      </Button>
    </Card>
  );
}
