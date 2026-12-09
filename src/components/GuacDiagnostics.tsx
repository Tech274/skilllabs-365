import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, ShieldAlert, Globe, RefreshCw, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type BlockReason = "mixed-content" | "frame-denied" | "unreachable" | "no-url" | null;

interface Props {
  gatewayUrl: string;
  blockReason: BlockReason;
  onRetry?: () => void;
  onOpenNewTab?: () => void;
  className?: string;
}

const REASON_COPY: Record<Exclude<BlockReason, null>, { title: string; detail: string; steps: string[] }> = {
  "mixed-content": {
    title: "Blocked: HTTP gateway inside an HTTPS page",
    detail:
      "This app is served over HTTPS while the Guacamole gateway is served over plain HTTP. Browsers block that combination (mixed content), so the desktop cannot be embedded.",
    steps: [
      "Terminate TLS on the gateway (Let's Encrypt / nginx) and serve it as https://",
      "Or put the gateway behind an HTTPS reverse proxy and set that URL in Settings → Gateway → Public Gateway URL",
      "Until then, use Open Session in New Tab — the session itself is unaffected",
    ],
  },
  "frame-denied": {
    title: "Blocked: gateway refuses to be framed",
    detail:
      "The gateway responded but sent X-Frame-Options / frame-ancestors headers that forbid embedding from this origin.",
    steps: [
      "Allow this origin in the gateway's Content-Security-Policy frame-ancestors directive",
      "Remove X-Frame-Options: DENY / SAMEORIGIN from the reverse proxy config",
      "Use Open Session in New Tab as a workaround",
    ],
  },
  unreachable: {
    title: "Gateway did not respond in time",
    detail: "The iframe never finished loading. The gateway may be down, private, or blocked by a firewall.",
    steps: [
      "Verify the gateway host is reachable from the public internet",
      "Check the Guacamole container and guacd are running",
      "Retry the connection — a fresh scoped token will be issued",
    ],
  },
  "no-url": {
    title: "No gateway URL was issued",
    detail: "The backend did not return a session URL, usually because gateway credentials are missing.",
    steps: [
      "Confirm the gateway URL and admin credentials are configured in backend secrets",
      "Check Settings → Gateway for a Public Gateway URL override",
    ],
  },
};

export function GuacDiagnostics({ gatewayUrl, blockReason, onRetry, onOpenNewTab, className }: Props) {
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);

  let gatewayOrigin = "—";
  let gatewayScheme = "—";
  try {
    const u = new URL(gatewayUrl);
    gatewayOrigin = u.origin;
    gatewayScheme = u.protocol.replace(":", "");
  } catch { /* no url yet */ }

  const copy = blockReason ? REASON_COPY[blockReason] : null;
  const rows = [
    { label: "App origin", value: origin || "—" },
    { label: "Detected gateway", value: gatewayOrigin },
    { label: "Gateway scheme", value: gatewayScheme.toUpperCase() },
    { label: "Embeddable", value: blockReason ? "No" : "Yes" },
    { label: "Block reason", value: blockReason ?? "none" },
  ];

  return (
    <div className={cn("rounded-xl border border-border bg-card p-5 text-left w-full max-w-2xl", className)}>
      <div className="flex items-center gap-2 mb-3">
        {blockReason ? (
          <ShieldAlert className="h-4 w-4 text-warning" />
        ) : (
          <CheckCircle2 className="h-4 w-4 text-success" />
        )}
        <h3 className="text-sm font-semibold text-foreground">Connection Diagnostics</h3>
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs mb-4">
        {rows.map((r) => (
          <div key={r.label} className="contents">
            <dt className="text-muted-foreground">{r.label}</dt>
            <dd className="font-mono text-foreground break-all">{r.value}</dd>
          </div>
        ))}
      </dl>

      {copy && (
        <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 space-y-2">
          <div className="flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 text-warning shrink-0 mt-0.5" />
            <div>
              <p className="text-xs font-semibold text-warning">{copy.title}</p>
              <p className="text-xs text-muted-foreground mt-1">{copy.detail}</p>
            </div>
          </div>
          <ul className="list-disc pl-8 space-y-1 text-xs text-muted-foreground">
            {copy.steps.map((s) => <li key={s}>{s}</li>)}
          </ul>
        </div>
      )}

      {gatewayUrl && (
        <p className="mt-3 text-[10px] font-mono text-muted-foreground break-all flex items-start gap-1.5">
          <Globe className="h-3 w-3 shrink-0 mt-0.5" /> {gatewayUrl}
        </p>
      )}

      {(onRetry || onOpenNewTab) && (
        <div className="flex gap-2 mt-4">
          {onRetry && (
            <Button size="sm" variant="outline" onClick={onRetry}>
              <RefreshCw className="h-3.5 w-3.5 mr-1.5" /> Retry
            </Button>
          )}
          {onOpenNewTab && gatewayUrl && (
            <Button size="sm" onClick={onOpenNewTab}>
              <ExternalLink className="h-3.5 w-3.5 mr-1.5" /> Open Session in New Tab
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
