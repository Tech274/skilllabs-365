import { useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Checkbox } from "@/components/ui/checkbox";
import { Check, Clock, Copy, ExternalLink, ListChecks, Target, Trash2 } from "lucide-react";
import { toast } from "@/hooks/use-toast";
import { signGuideImage, type LabGuideBundle } from "@/lib/lab-guides";
import { cn } from "@/lib/utils";

interface Props {
  bundle: LabGuideBundle;
  /** Compact layout for the in-session side panel. */
  compact?: boolean;
  /** Persisted tick state key; ticks are remembered per browser. */
  progressKey?: string;
}

function StepImage({ path }: { path: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void signGuideImage(path).then((signed) => {
      if (active) setUrl(signed);
    });
    return () => {
      active = false;
    };
  }, [path]);
  if (!url) return null;
  return <img src={url} alt="" loading="lazy" className="mt-2 w-full rounded-md border border-border" />;
}

const Bullets = ({ items }: { items: string[] }) => (
  <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
    {items.map((item, i) => <li key={i}>{item}</li>)}
  </ul>
);

export function LabGuideView({ bundle, compact = false, progressKey }: Props) {
  const { guide, steps } = bundle;
  const storageKey = progressKey ? `lab-guide-progress:${progressKey}` : null;
  const [done, setDone] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!storageKey) return;
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw) setDone(JSON.parse(raw));
    } catch {
      /* ignore unreadable progress */
    }
  }, [storageKey]);

  const toggle = (id: string) => {
    setDone((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      if (storageKey) {
        try {
          window.localStorage.setItem(storageKey, JSON.stringify(next));
        } catch {
          /* storage full or blocked */
        }
      }
      return next;
    });
  };

  const completed = useMemo(() => steps.filter((s) => done[s.id]).length, [steps, done]);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast({ title: "Copied" });
    } catch {
      toast({ title: "Could not copy", variant: "destructive" });
    }
  };

  return (
    <div className={cn("space-y-5", compact && "space-y-4 text-sm")}>
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h3 className={cn("font-semibold", compact ? "text-base" : "text-lg")}>{guide.title}</h3>
          {guide.difficulty && <Badge variant="outline">{guide.difficulty}</Badge>}
          {guide.duration_min != null && (
            <Badge variant="secondary" className="gap-1">
              <Clock className="h-3 w-3" /> {guide.duration_min} min
            </Badge>
          )}
          {steps.length > 0 && (
            <Badge variant="outline" className="gap-1">
              <ListChecks className="h-3 w-3" /> {completed}/{steps.length} done
            </Badge>
          )}
        </div>
        {guide.objective && (
          <p className="mt-2 flex gap-2 text-sm text-muted-foreground">
            <Target className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <span>{guide.objective}</span>
          </p>
        )}
      </div>

      {guide.prerequisites.length > 0 && (
        <section>
          <h4 className="text-sm font-medium">Before you start</h4>
          <Bullets items={guide.prerequisites} />
        </section>
      )}

      <Separator />

      <section className="space-y-3">
        <h4 className="text-sm font-medium">Steps</h4>
        {steps.map((step) => (
          <div
            key={step.id}
            className={cn(
              "rounded-lg border border-border p-3 transition-colors",
              done[step.id] && "border-primary/40 bg-primary/5",
            )}
          >
            <div className="flex items-start gap-3">
              <Checkbox
                checked={Boolean(done[step.id])}
                onCheckedChange={() => toggle(step.id)}
                aria-label={`Mark step ${step.position} done`}
                className="mt-0.5"
              />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Step {step.position}
                </p>
                {step.heading && <p className="font-medium">{step.heading}</p>}
                {step.body.map((line, i) => (
                  <p key={i} className="mt-1 text-sm text-muted-foreground">{line}</p>
                ))}
                {step.command && (
                  <div className="mt-2 flex items-start gap-2 rounded-md bg-muted p-2">
                    <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-words text-xs">
                      {step.command}
                    </pre>
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => copy(step.command!)}>
                      <Copy className="h-3.5 w-3.5" />
                      <span className="sr-only">Copy command</span>
                    </Button>
                  </div>
                )}
                {step.note && (
                  <p className="mt-2 rounded-md border-l-2 border-primary/50 bg-muted/50 p-2 text-xs text-muted-foreground">
                    {step.note}
                  </p>
                )}
                {step.image_path && <StepImage path={step.image_path} />}
              </div>
            </div>
          </div>
        ))}
      </section>

      {guide.validation.length > 0 && (
        <section>
          <h4 className="flex items-center gap-2 text-sm font-medium">
            <Check className="h-4 w-4 text-primary" /> How to check it worked
          </h4>
          <Bullets items={guide.validation} />
        </section>
      )}

      {guide.cleanup.length > 0 && (
        <section>
          <h4 className="flex items-center gap-2 text-sm font-medium">
            <Trash2 className="h-4 w-4 text-primary" /> Cleanup
          </h4>
          <Bullets items={guide.cleanup} />
        </section>
      )}

      {guide.reference_links.length > 0 && (
        <section>
          <h4 className="text-sm font-medium">Further reading</h4>
          <ul className="mt-1 space-y-1 text-sm">
            {guide.reference_links.map((link, i) => (
              <li key={i}>
                <a
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {link.label} <ExternalLink className="h-3 w-3" />
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

export default LabGuideView;
