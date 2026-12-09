import { useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { toast } from "@/hooks/use-toast";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import {
  deleteSkuMapping, listSkuMappings, upsertSkuMapping, type SkuMapping,
} from "@/lib/skilltrack-skus";

const NONE = "__none__";

interface Option { id: string; name: string }

/** Admin editor mapping each SkillTrack SKU to the lab it unlocks. */
export function SkuMappingManager() {
  const [rows, setRows] = useState<SkuMapping[]>([]);
  const [labs, setLabs] = useState<Option[]>([]);
  const [templates, setTemplates] = useState<Option[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [sku, setSku] = useState("");
  const [cert, setCert] = useState("");
  const [labId, setLabId] = useState(NONE);
  const [tplId, setTplId] = useState(NONE);

  const load = async () => {
    setLoading(true);
    try {
      const [maps, labRes, tplRes] = await Promise.all([
        listSkuMappings(),
        supabase.from("lab_templates").select("id, name").order("name"),
        supabase.from("access_templates").select("id, name").order("name"),
      ]);
      setRows(maps);
      setLabs(labRes.data ?? []);
      setTemplates(tplRes.data ?? []);
    } catch (err) {
      toast({
        title: "Could not load SKU mapping",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const add = async () => {
    if (!sku.trim()) {
      toast({ title: "Enter a SKU", variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      await upsertSkuMapping({
        sku,
        certification_slug: cert,
        lab_template_id: labId === NONE ? null : labId,
        access_template_id: tplId === NONE ? null : tplId,
      });
      setSku("");
      setCert("");
      setLabId(NONE);
      setTplId(NONE);
      await load();
      toast({ title: "SKU mapped" });
    } catch (err) {
      toast({
        title: "Could not save mapping",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string) => {
    try {
      await deleteSkuMapping(id);
      setRows((prev) => prev.filter((r) => r.id !== id));
    } catch (err) {
      toast({
        title: "Could not remove mapping",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    }
  };

  const nameOf = (list: Option[], id: string | null) =>
    id ? list.find((o) => o.id === id)?.name ?? "—" : "—";

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="p-4 grid gap-3 md:grid-cols-5">
          <Input placeholder="SKU (e.g. AZ-900-LAB)" value={sku} onChange={(e) => setSku(e.target.value)} />
          <Input placeholder="Certification (optional)" value={cert} onChange={(e) => setCert(e.target.value)} />
          <Select value={labId} onValueChange={setLabId}>
            <SelectTrigger><SelectValue placeholder="Desktop lab" /></SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>No desktop lab</SelectItem>
              {labs.map((l) => <SelectItem key={l.id} value={l.id}>{l.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={tplId} onValueChange={setTplId}>
            <SelectTrigger><SelectValue placeholder="Cloud access template" /></SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>No cloud template</SelectItem>
              {templates.map((t) => <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Button onClick={add} disabled={saving} className="gap-1.5">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Map SKU
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="flex justify-center py-12">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/30 text-xs text-muted-foreground">
                    <th className="text-left p-3">SKU</th>
                    <th className="text-left p-3">Certification</th>
                    <th className="text-left p-3">Desktop lab</th>
                    <th className="text-left p-3">Cloud access template</th>
                    <th className="text-right p-3"></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} className="border-b border-border/50 hover:bg-muted/20">
                      <td className="p-3">
                        <Badge variant="outline" className="font-mono text-[10px]">{r.sku}</Badge>
                      </td>
                      <td className="p-3 text-muted-foreground">{r.certification_slug || "—"}</td>
                      <td className="p-3 text-muted-foreground">{nameOf(labs, r.lab_template_id)}</td>
                      <td className="p-3 text-muted-foreground">{nameOf(templates, r.access_template_id)}</td>
                      <td className="p-3 text-right">
                        <Button size="sm" variant="ghost" className="text-destructive" onClick={() => remove(r.id)}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </td>
                    </tr>
                  ))}
                  {rows.length === 0 && (
                    <tr><td colSpan={5} className="p-8 text-center text-muted-foreground">No SKUs mapped yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export default SkuMappingManager;
