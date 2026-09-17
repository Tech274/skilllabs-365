import {
  LayoutDashboard, Server, Users, Globe, DollarSign, Activity, Shield,
  Settings, Cloud, BookOpen, LogOut, GraduationCap, FileText,
  Loader2, X, KeyRound, Sparkles, ChevronRight, Rocket, ClipboardList, ShieldCheck, History, Gauge, AppWindow, Unlock } from "lucide-react";

import { BRAND } from "@/lib/brand";
import { NavLink } from "@/components/NavLink";
import { useLocation } from "react-router-dom";
import { useAuth } from "@/hooks/use-auth";
import { useProvisioning } from "@/hooks/use-provisioning";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Sidebar, SidebarContent, SidebarGroup, SidebarGroupContent,
  SidebarGroupLabel, SidebarMenu, SidebarMenuButton, SidebarMenuItem,
  SidebarMenuSub, SidebarMenuSubButton, SidebarMenuSubItem,
  SidebarHeader, SidebarFooter, useSidebar,
} from "@/components/ui/sidebar";
import { useEffect, useState } from "react";
import type { LucideIcon } from "lucide-react";

type NavLeaf = { title: string; url: string; icon: LucideIcon };
type NavNode = NavLeaf & { children?: NavLeaf[] };

const adminItems: NavNode[] = [
  { title: "Overview", url: "/", icon: LayoutDashboard },
  {
    title: "Provisioning", url: "/admin/provisioning-status", icon: Rocket,
    children: [
      { title: "Status", url: "/admin/provisioning-status", icon: Activity },
      { title: "Error Breakdown", url: "/admin/provisioning-errors", icon: Activity },
      { title: "Retries", url: "/admin/provisioning-retries", icon: Activity },
      { title: "Export", url: "/admin/provisioning-export", icon: FileText },
      { title: "Resource Providers", url: "/admin/resource-providers", icon: Cloud },
      { title: "Credential Validation", url: "/admin/credential-validation", icon: KeyRound },
      { title: "Impersonation", url: "/admin/impersonation", icon: KeyRound },

      { title: "Regions", url: "/regions", icon: Globe },
    ],
  },
  {
    title: "VMs & Sessions", url: "/vms", icon: Server,
    children: [
      { title: "Virtual Machines", url: "/vms", icon: Server },
      { title: "Sessions", url: "/sessions", icon: Users },
      { title: "Session Lifecycle", url: "/admin/session-lifecycle", icon: Activity },
      { title: "Lab Management", url: "/labs", icon: BookOpen },
    ],
  },
  {
    title: "Access", url: "/admin/access-catalogue", icon: KeyRound,
    children: [
      { title: "Cloud Access Catalogue", url: "/admin/access-catalogue", icon: KeyRound },
      { title: "Lab Grants", url: "/admin/manual-grants", icon: Unlock },
      { title: "Access Requests", url: "/admin/access-requests", icon: ClipboardList },
      { title: "Cloud Workspaces", url: "/admin/applications", icon: AppWindow },
      { title: "Workspace Launches", url: "/admin/workspace-launches", icon: AppWindow },
      { title: "SkillTrack Handoffs", url: "/admin/skilltrack-leads", icon: ClipboardList },
      { title: "Learner Lab Access", url: "/admin/access-grants", icon: ShieldCheck },
      { title: "User Management", url: "/users", icon: Users },
    ],
  },
  {
    title: "Reports", url: "/reports", icon: FileText,
    children: [
      { title: "Daily Reports", url: "/reports", icon: FileText },
      { title: "Cloud Reports", url: "/admin/cloud-reports", icon: FileText },
      { title: "Cost Analytics", url: "/costs", icon: DollarSign },
    ],
  },
  {
    title: "Audit Logs", url: "/admin/audit-log", icon: ClipboardList,
    children: [
      { title: "Platform Audit", url: "/admin/platform-audit", icon: ClipboardList },
      { title: "Admin Audit Log", url: "/admin/audit-log", icon: ClipboardList },
      { title: "Session Audit Log", url: "/audit-log", icon: ClipboardList },
      { title: "Readiness Blocks", url: "/admin/readiness-audit", icon: ClipboardList },
      { title: "Readiness Timeline", url: "/admin/readiness-timeline", icon: History },
      { title: "Readiness Monitor", url: "/admin/readiness-metrics", icon: Gauge },
      { title: "Cloud Access Audit", url: "/admin/access-audit", icon: ShieldCheck },
      { title: "Lab Assignments", url: "/admin/lab-assignment-audit", icon: ClipboardList },
      { title: "Watchdog Queue", url: "/admin/watchdog-queue", icon: Activity },
    ],
  },
];

const instructorItems: NavNode[] = [
  { title: "Dashboard", url: "/instructor", icon: GraduationCap },
  { title: "Access Requests", url: "/admin/access-requests", icon: ClipboardList },
  { title: "Sessions", url: "/sessions", icon: Users },
];

const studentItems: NavNode[] = [
  { title: "Dashboard", url: "/student", icon: LayoutDashboard },
  { title: "Cloud Access", url: "/cloud-access", icon: KeyRound },
  { title: "Cloud Workspaces", url: "/applications", icon: AppWindow },
];

const systemItems: NavNode[] = [
  { title: "AI Status", url: "/admin/ai-status", icon: Sparkles },
  { title: "Health", url: "/health", icon: Activity },
  { title: "Security", url: "/security", icon: Shield },
  { title: "Settings", url: "/settings", icon: Settings },
];

const SignOutButton = ({ collapsed }: { collapsed?: boolean }) => {
  const { signOut } = useAuth();
  return (
    <Button variant="ghost" size={collapsed ? "icon" : "sm"} className="w-full text-muted-foreground hover:text-foreground" onClick={signOut}>
      <LogOut className="h-4 w-4" />
      {!collapsed && <span className="ml-2">Sign Out</span>}
    </Button>
  );
};

function SidebarProvisioningIndicator({ collapsed }: { collapsed: boolean }) {
  const { isProvisioning, labName, startedAt, cancelling, cancelProvisioning } = useProvisioning();
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!isProvisioning || !startedAt) return;
    const interval = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(interval);
  }, [isProvisioning, startedAt]);

  if (!isProvisioning) return null;

  const pct = Math.min((elapsed / 90) * 100, 95);

  if (collapsed) {
    return (
      <div className="flex justify-center py-2" title={`Provisioning: ${labName}`}>
        <div className="relative">
          <Server className="h-4 w-4 text-primary" />
          <span className="absolute -top-1 -right-1 h-2.5 w-2.5 rounded-full bg-primary animate-pulse" />
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-primary/20 bg-primary/5 p-3 space-y-2">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Loader2 className="h-3.5 w-3.5 text-primary animate-spin" />
          <span className="text-[11px] font-medium text-foreground truncate">Provisioning</span>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="h-5 w-5 text-muted-foreground hover:text-destructive"
          onClick={cancelProvisioning}
          disabled={cancelling}
        >
          {cancelling ? <Loader2 className="h-3 w-3 animate-spin" /> : <X className="h-3 w-3" />}
        </Button>
      </div>
      <p className="text-[10px] text-muted-foreground truncate">{labName}</p>
      <Progress value={pct} className="h-1.5" />
      <p className="text-[9px] text-muted-foreground font-mono">
        {elapsed < 90 ? `~${Math.max(90 - elapsed, 0)}s remaining` : "almost there..."}
      </p>
    </div>
  );
}

function NavTree({ items, collapsed }: { items: NavNode[]; collapsed: boolean }) {
  const location = useLocation();
  const isActive = (path: string) => location.pathname === path;

  return (
    <SidebarMenu>
      {items.map((item) => {
        if (!item.children?.length) {
          return (
            <SidebarMenuItem key={item.title}>
              <SidebarMenuButton asChild isActive={isActive(item.url)}>
                <NavLink to={item.url} end>
                  <item.icon className="h-4 w-4" />
                  {!collapsed && <span>{item.title}</span>}
                </NavLink>
              </SidebarMenuButton>
            </SidebarMenuItem>
          );
        }

        const groupActive = item.children.some((c) => isActive(c.url));

        if (collapsed) {
          return (
            <SidebarMenuItem key={item.title}>
              <SidebarMenuButton asChild isActive={groupActive} tooltip={item.title}>
                <NavLink to={item.children[0].url}>
                  <item.icon className="h-4 w-4" />
                </NavLink>
              </SidebarMenuButton>
            </SidebarMenuItem>
          );
        }

        return (
          <Collapsible key={item.title} defaultOpen={groupActive} className="group/collapsible">
            <SidebarMenuItem>
              <CollapsibleTrigger asChild>
                <SidebarMenuButton isActive={groupActive}>
                  <item.icon className="h-4 w-4" />
                  <span>{item.title}</span>
                  <ChevronRight className="ml-auto h-4 w-4 transition-transform group-data-[state=open]/collapsible:rotate-90" />
                </SidebarMenuButton>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <SidebarMenuSub>
                  {item.children.map((child) => (
                    <SidebarMenuSubItem key={child.url + child.title}>
                      <SidebarMenuSubButton asChild isActive={isActive(child.url)}>
                        <NavLink to={child.url} end>
                          <span>{child.title}</span>
                        </NavLink>
                      </SidebarMenuSubButton>
                    </SidebarMenuSubItem>
                  ))}
                </SidebarMenuSub>
              </CollapsibleContent>
            </SidebarMenuItem>
          </Collapsible>
        );
      })}
    </SidebarMenu>
  );
}

export function AppSidebar() {
  const { state } = useSidebar();
  const collapsed = state === "collapsed";
  const { isAdmin, isInstructor } = useAuth();

  const navItems = isAdmin ? adminItems : isInstructor ? instructorItems : studentItems;
  const roleLabel = isAdmin ? "Platform Admin" : isInstructor ? "Instructor" : "Student";

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader className="p-4">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 glow-primary overflow-hidden">
            <img
              src={BRAND.logoUrl}
              alt={`${BRAND.name} logo`}
              className="h-7 w-7 object-contain"
              onError={(e) => {
                const el = e.currentTarget;
                if (!el.src.endsWith(BRAND.logoFallbackUrl)) el.src = BRAND.logoFallbackUrl;
              }}
            />
          </div>
          {!collapsed && (
            <div>
              <h2 className="text-sm font-semibold text-foreground">{BRAND.name}</h2>
              <p className="text-xs text-muted-foreground">{roleLabel}</p>
            </div>
          )}
        </div>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>{isAdmin ? "Operations" : "Navigation"}</SidebarGroupLabel>
          <SidebarGroupContent>
            <NavTree items={navItems} collapsed={collapsed} />
          </SidebarGroupContent>
        </SidebarGroup>
        {isAdmin && (
          <SidebarGroup>
            <SidebarGroupLabel>System</SidebarGroupLabel>
            <SidebarGroupContent>
              <NavTree items={systemItems} collapsed={collapsed} />
            </SidebarGroupContent>
          </SidebarGroup>
        )}
      </SidebarContent>
      <SidebarFooter className="p-4 space-y-2">
        <SidebarProvisioningIndicator collapsed={collapsed} />
        {!collapsed && (
          <>
            <div className="rounded-lg border border-border bg-muted/50 p-3">
              <div className="flex items-center gap-2">
                <div className="h-2 w-2 rounded-full bg-success animate-pulse" />
                <span className="text-xs text-muted-foreground">All systems operational</span>
              </div>
            </div>
            <SignOutButton />
          </>
        )}
        {collapsed && <SignOutButton collapsed />}
      </SidebarFooter>
    </Sidebar>
  );
}
