import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/hooks/use-toast";
import { KeyRound, FolderOpen, Plus, Trash2, Loader2 } from "lucide-react";
import {
  listLabSecrets, upsertLabSecret, deleteLabSecret,
  listLabFolders, upsertLabFolder, deleteLabFolder,
  maskSecret, type LabSecret, type LabFolder,
} from "@/lib/lab-workbench";

interface Props {
  labTemplateId: string;
}

/** Admin editor: the API keys and working folders learners see for this lab. */
export function LabWorkbenchManager({ labTemplateId }: Props) {
  const [secrets, setSecrets] = useState<LabSecret[]>([]);
  const [folders, setFolders] = useState<LabFolder[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState("");
  const [value, setValue] = useState("");
  const [hint, setHint] = useState("");
  const [path, setPath] = useState("");
  const [description, setDescription] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [s, f] = await Promise.all([
        listLabSecrets(labTemplateId).catch(() => []),
        listLabFolders(labTemplateId).catch(() => []),
      ]);
      setSecrets(s);
      setFolders(f);
    } finally {
      setLoading(false);
    }
  }, [labTemplateId]);

  useEffect(() => { void load(); }, [load]);

  const fail = (e: unknown) =>
    toast({ title: "Could not save", description: e instanceof Error ? e.message : "Try again.", variant: "destructive" });

  const addSecret = async () => {
    if (!label.trim() || !value.trim()) return;
    setBusy(true);
    try {
      await upsertLabSecret({ lab_template_id: labTemplateId, label, secret_value: value, hint, sort_order: secrets.length });
      setLabel(""); setValue(""); setHint("");
      await load();
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const addFolder = async () => {
    if (!path.trim()) return;
    setBusy(true);
    try {
      await upsertLabFolder({ lab_template_id: labTemplateId, path, description, sort_order: folders.length });
      setPath(""); setDescription("");
      await load();
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  if (loading) {
    return <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>;
  }

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <p className="flex items-center gap-2 text-sm font-medium"><KeyRound className="h-4 w-4 text-primary" /> Lab keys</p>
        {secrets.map((s) => (
          <div key={s.id} className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
            <div className="min-w-0">
              <p className="text-sm font-medium">{s.label}</p>
              <code className="font-mono text-xs text-muted-foreground">{maskSecret(s.secret_value)}</code>
            </div>
            <Button
              variant="ghost" size="icon" className="h-8 w-8" aria-label={`Remove ${s.label}`}
              onClick={async () => { await deleteLabSecret(s.id).catch(fail); await load(); }}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        ))}
        <div className="grid gap-2 sm:grid-cols-3">
          <div className="space-y-1">
            <Label className="text-xs">Key name</Label>
            <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Gemini API Key" />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Value</Label>
            <Input type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Paste the key" />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Note (optional)</Label>
            <Input value={hint} onChange={(e) => setHint(e.target.value)} placeholder="Paste into the lab terminal" />
          </div>
        </div>
        <Button size="sm" disabled={busy || !label.trim() || !value.trim()} onClick={addSecret}>
          <Plus className="mr-1 h-4 w-4" /> Add key
        </Button>
      </section>

      <section className="space-y-3">
        <p className="flex items-center gap-2 text-sm font-medium"><FolderOpen className="h-4 w-4 text-primary" /> Working folders</p>
        {folders.map((f) => (
          <div key={f.id} className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
            <div className="min-w-0">
              <code className="block truncate font-mono text-xs">{f.path}</code>
              {f.description && <p className="text-xs text-muted-foreground">{f.description}</p>}
            </div>
            <Button
              variant="ghost" size="icon" className="h-8 w-8" aria-label={`Remove ${f.path}`}
              onClick={async () => { await deleteLabFolder(f.id).catch(fail); await load(); }}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        ))}
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label className="text-xs">Folder path</Label>
            <Input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/home/labuser/project" className="font-mono" />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Description (optional)</Label>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Starter code" />
          </div>
        </div>
        <Button size="sm" disabled={busy || !path.trim()} onClick={addFolder}>
          <Plus className="mr-1 h-4 w-4" /> Add folder
        </Button>
      </section>
    </div>
  );
}
