import { CheckCircle2, CircleDashed, AlertCircle, KeyRound } from "lucide-react";
import { CREDENTIAL_CHECKLIST, CREDENTIAL_OUTPUT, PROVIDER_META, type CloudProvider } from "@/lib/cloud-access";

interface Props {
  provider: string;
  /** Readiness blockers returned by the orchestrator (field + message). */
  blockers?: { field: string; message: string }[];
  /** true once the template can mint credentials. */
  ready: boolean;
}

/**
 * Per-cloud checklist shown on the learner's link screen. It explains exactly
 * which credentials the platform will generate for this cloud and which
 * administrator-side bindings are still missing.
 */
export function CloudCredentialChecklist({ provider, blockers = [], ready }: Props) {
  const items = CREDENTIAL_CHECKLIST[provider] ?? [];
  const outputs = CREDENTIAL_OUTPUT[provider] ?? [];
  const meta = PROVIDER_META[provider as CloudProvider];
  if (items.length === 0) return null;

  const blockerFor = (field: string) => blockers.find((b) => b.field === field);

  return (
    <div className="rounded-xl border border-border bg-card/60 p-4 space-y-4">
      <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        <KeyRound className="h-3.5 w-3.5" /> What {meta?.label ?? provider} will issue
      </div>

      <ul className="space-y-2">
        {items.map((item) => {
          const blocked = blockerFor(item.field);
          const done = ready || !blocked;
          return (
            <li key={item.field} className="flex items-start gap-2.5 text-xs">
              {blocked ? (
                <AlertCircle className="h-4 w-4 shrink-0 text-warning mt-0.5" />
              ) : done ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-success mt-0.5" />
              ) : (
                <CircleDashed className="h-4 w-4 shrink-0 text-muted-foreground mt-0.5" />
              )}
              <div className="min-w-0">
                <span className="font-medium text-foreground">{item.label}</span>
                {!item.required && <span className="ml-1.5 text-[10px] uppercase tracking-wider text-muted-foreground">optional</span>}
                <p className="text-muted-foreground mt-0.5">{blocked ? blocked.message : item.detail}</p>
              </div>
            </li>
          );
        })}
      </ul>

      {outputs.length > 0 && (
        <div className="rounded-lg border border-border/60 bg-background/40 p-3">
          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
            {ready ? "You will receive" : "Once configured you will receive"}
          </p>
          <ul className="mt-1.5 list-disc pl-4 space-y-1 text-xs text-muted-foreground">
            {outputs.map((o) => <li key={o}>{o}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}
