import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AppWindow, ArrowRight } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import {
  useWorkspaceEmailDomain, useWorkspaceLauncher, WorkspaceTile, type Workspace,
} from "@/components/WorkspaceLauncher";
import { useWorkspaceAffinity } from "@/hooks/use-workspace-affinity";
import { orderByAffinity } from "@/lib/workspace-launches";

/** Compact workspaces strip for the student dashboard, favorites/most-used first. */
export function WorkspacesSection({ limit = 6 }: { limit?: number }) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const domain = useWorkspaceEmailDomain();
  const { open, dialog } = useWorkspaceLauncher(domain);
  const { favorites, recentOrder, toggleFavorite } = useWorkspaceAffinity();

  useEffect(() => {
    supabase
      .from("platform_applications")
      .select("*")
      .eq("status", "active")
      .order("name")
      .then(({ data }) => setWorkspaces(data ?? []));
  }, []);

  const visible = useMemo(
    () => orderByAffinity(workspaces, favorites, recentOrder).slice(0, limit),
    [workspaces, favorites, recentOrder, limit],
  );

  if (visible.length === 0) return null;


  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <AppWindow className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">Cloud Workspaces</h2>
        </div>
        <Button asChild variant="ghost" size="sm" className="h-7 text-xs">
          <Link to="/applications">
            View all workspaces <ArrowRight className="h-3.5 w-3.5 ml-1" />
          </Link>
        </Button>
      </div>
      <div className="grid gap-3 grid-cols-2 sm:grid-cols-3 lg:grid-cols-6">
        {visible.map((w) => (
          <WorkspaceTile
            key={w.id}
            workspace={w}
            onOpen={open}
            compact
            isFavorite={favorites.has(w.id)}
            onToggleFavorite={toggleFavorite}
          />
        ))}

      </div>
      {dialog}
    </section>
  );
}
