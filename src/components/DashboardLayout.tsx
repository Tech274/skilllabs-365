import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/AppSidebar";
import { Sun, Moon } from "lucide-react";
import { useTheme } from "@/hooks/use-theme";
import { Button } from "@/components/ui/button";
import { NotificationsDropdown } from "@/components/NotificationsDropdown";
import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";

export function DashboardLayout({ children }: { children: React.ReactNode }) {
  const { theme, toggle } = useTheme();
  const [activeCount, setActiveCount] = useState<number | null>(null);

  useEffect(() => {
    const fetchCount = async () => {
      const { count } = await supabase
        .from("sessions")
        .select("*", { count: "exact", head: true })
        .eq("status", "active");
      setActiveCount(count ?? 0);
    };
    fetchCount();

    const channel = supabase
      .channel("header-session-count")
      .on("postgres_changes", { event: "*", schema: "public", table: "sessions" }, () => fetchCount())
      .subscribe();

    return () => { supabase.removeChannel(channel); };
  }, []);

  return (
    <SidebarProvider>
      <div className="min-h-screen flex w-full">
        <AppSidebar />
        <div className="flex-1 flex flex-col min-w-0">
          <header className="h-14 flex items-center justify-between border-b border-border bg-card/50 backdrop-blur-sm px-3 sm:px-4 sticky top-0 z-10">
            <div className="flex items-center gap-2">
              <SidebarTrigger />
              <span className="text-sm font-mono text-muted-foreground hidden sm:inline">v2.4.1</span>
            </div>
            <div className="flex items-center gap-2 sm:gap-3">
              <div className="hidden sm:flex items-center gap-2 text-xs font-mono text-muted-foreground">
                <div className={`h-1.5 w-1.5 rounded-full ${activeCount && activeCount > 0 ? "bg-success" : "bg-muted-foreground"}`} />
                <span>{activeCount !== null ? `${activeCount} active session${activeCount !== 1 ? "s" : ""}` : "—"}</span>
              </div>
              <Button variant="ghost" size="icon" onClick={toggle} className="h-8 w-8" aria-label={theme === 'dark' ? "Switch to light theme" : "Switch to dark theme"} title={theme === 'dark' ? "Switch to light theme" : "Switch to dark theme"}>
                {theme === 'dark' ? <Sun className="h-4 w-4 text-muted-foreground" /> : <Moon className="h-4 w-4 text-muted-foreground" />}
              </Button>
              <NotificationsDropdown />
            </div>
          </header>
          <main className="flex-1 overflow-auto p-3 sm:p-6">
            {children}
          </main>
        </div>
      </div>
    </SidebarProvider>
  );
}
