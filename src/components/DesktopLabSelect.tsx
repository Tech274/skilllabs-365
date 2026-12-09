import { useEffect, useState } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";

const NONE = "__none__";

interface Props {
  templateId: string;
  value: string | null;
  onChanged?: (value: string | null) => void;
}

/** Picks the desktop lab learners open inside the session for this cloud template. */
export function DesktopLabSelect({ templateId, value, onChanged }: Props) {
  const [labs, setLabs] = useState<{ id: string; name: string }[]>([]);

  useEffect(() => {
    void supabase
      .from("lab_templates")
      .select("id, name")
      .eq("status", "published")
      .order("name")
      .then(({ data }) => setLabs(data ?? []));
  }, []);

  const save = async (next: string) => {
    const desktop_lab_template_id = next === NONE ? null : next;
    const { error } = await supabase
      .from("access_templates")
      .update({ desktop_lab_template_id })
      .eq("id", templateId);
    if (error) {
      toast({ title: "Could not save lab environment", description: error.message, variant: "destructive" });
      return;
    }
    onChanged?.(desktop_lab_template_id);
    toast({ title: "Lab environment updated" });
  };

  return (
    <div className="pt-3 mt-2 border-t border-border/40 space-y-1.5">
      <Label className="text-[11px] text-muted-foreground">Lab environment (desktop)</Label>
      <Select value={value ?? NONE} onValueChange={save}>
        <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>No desktop — credentials only</SelectItem>
          {labs.map((l) => <SelectItem key={l.id} value={l.id}>{l.name}</SelectItem>)}
        </SelectContent>
      </Select>
      <p className="text-[10px] leading-snug text-muted-foreground">
        When set, learners get an “Open lab desktop” button alongside their cloud sign-in link.
      </p>
    </div>
  );
}

export default DesktopLabSelect;
