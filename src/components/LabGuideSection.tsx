import { useEffect, useState } from "react";
import { BookOpen, ChevronDown } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { LabGuideView } from "@/components/LabGuideView";
import { fetchGuide, type LabGuideBundle } from "@/lib/lab-guides";
import { cn } from "@/lib/utils";

interface Props {
  accessTemplateId?: string;
  labTemplateId?: string;
  /** Start open — used next to a running lab. */
  defaultOpen?: boolean;
}

/** Step-by-step guide for a lab, shown to learners when one has been published. */
export function LabGuideSection({ accessTemplateId, labTemplateId, defaultOpen = true }: Props) {
  const [bundle, setBundle] = useState<LabGuideBundle | null>(null);
  const [open, setOpen] = useState(defaultOpen);

  useEffect(() => {
    let active = true;
    void fetchGuide({ accessTemplateId, labTemplateId })
      .then((b) => {
        if (active) setBundle(b && b.guide.status === "published" ? b : null);
      })
      .catch(() => {
        /* a missing guide is not an error for the learner */
      });
    return () => {
      active = false;
    };
  }, [accessTemplateId, labTemplateId]);

  if (!bundle) return null;

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-xl border border-border bg-card/60">
      <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 p-4 text-left">
        <span className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <BookOpen className="h-3.5 w-3.5" /> Lab guide
        </span>
        <ChevronDown className={cn("h-4 w-4 text-muted-foreground transition-transform", open && "rotate-180")} />
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-border p-4">
        <LabGuideView bundle={bundle} progressKey={bundle.guide.id} />
      </CollapsibleContent>
    </Collapsible>
  );
}

export default LabGuideSection;
