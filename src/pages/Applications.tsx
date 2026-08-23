import { useEffect, useMemo, useState } from "react";
import { AppWindow, Search } from "lucide-react";
import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import {
  useWorkspaceEmailDomain, useWorkspaceLauncher, WorkspaceTile, type Workspace,
} from "@/components/WorkspaceLauncher";
import { WORKSPACE_CATEGORIES } from "@/lib/workspaces";

export default function Applications() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<string>("All");
  const domain = useWorkspaceEmailDomain();
  const { open, dialog } = useWorkspaceLauncher(domain);

  useEffect(() => {
    supabase
      .from("platform_applications")
      .select("*")
      .eq("status", "active")
      .order("category")
      .order("name")
      .then(({ data }) => {
        setWorkspaces(data ?? []);
        setLoading(false);
      });
  }, []);

  const categories = useMemo(
    () => ["All", ...WORKSPACE_CATEGORIES.filter((c) => workspaces.some((w) => w.category === c))],
    [workspaces],
  );

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return workspaces.filter((w) =>
      (category === "All" || w.category === category) &&
      (!term || w.name.toLowerCase().includes(term) || w.description.toLowerCase().includes(term)),
    );
  }, [workspaces, search, category]);

  return (
    <DashboardLayout>
      <div className="space-y-4">
        <div>
          <h1 className="text-xl font-semibold text-foreground">Cloud Workspaces</h1>
          <p className="text-sm text-muted-foreground">
            Launch hosted browser environments — editors, notebooks, dashboards and more.
          </p>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="relative sm:max-w-xs w-full">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search workspaces"
              className="pl-8 h-9"
              aria-label="Search workspaces"
            />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {categories.map((c) => (
              <Button
                key={c}
                size="sm"
                variant={category === c ? "secondary" : "ghost"}
                className="h-7 rounded-md text-xs"
                onClick={() => setCategory(c)}
              >
                {c}
              </Button>
            ))}
          </div>
        </div>

        {loading ? (
          <p className="text-sm text-muted-foreground">Loading workspaces…</p>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={AppWindow}
            title="No workspaces found"
            description="No active workspaces match your search or category filter."
          />
        ) : (
          <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {filtered.map((w) => (
              <WorkspaceTile key={w.id} workspace={w} onOpen={open} />
            ))}
          </div>
        )}
      </div>
      {dialog}
    </DashboardLayout>
  );
}
