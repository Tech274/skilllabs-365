import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { motion } from "framer-motion";
import { UserPlus, Shield, GraduationCap, BookOpen, MoreVertical, Search, Mail, Users, History, Clock, ArrowRight, KeyRound, Send, LockKeyhole, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";

type Role = 'admin' | 'instructor' | 'student';

interface UserRecord {
  id: string;
  user_id: string;
  display_name: string;
  email: string | null;
  role: Role;
  created_at: string;
  azure_object_id: string | null;
  gcp_principal_email: string | null;
}

interface ActivityLog {
  id: string;
  actor_id: string;
  target_user_id: string;
  action: string;
  details: { old_role?: string; new_role?: string };
  created_at: string;
  actor_name?: string;
  target_name?: string;
}

interface PendingInvitation {
  id: string;
  email: string;
  role: Role;
  invited_by: string;
  created_at: string;
  accepted: boolean;
}

const roleConfig = {
  admin: { icon: Shield, color: 'text-destructive', bg: 'bg-destructive/10', label: 'Admin' },
  instructor: { icon: BookOpen, color: 'text-primary', bg: 'bg-primary/10', label: 'Instructor' },
  student: { icon: GraduationCap, color: 'text-success', bg: 'bg-success/10', label: 'Student' },
};

export default function UserManagement() {
  const { user } = useAuth();
  const [users, setUsers] = useState<UserRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [inviteForm, setInviteForm] = useState({ email: '', role: 'student' as Role });
  const [inviting, setInviting] = useState(false);
  const [tab, setTab] = useState('all');
  const [mainTab, setMainTab] = useState('users');
  const [activityLogs, setActivityLogs] = useState<ActivityLog[]>([]);
  const [pendingInvitations, setPendingInvitations] = useState<PendingInvitation[]>([]);
  const [identityUser, setIdentityUser] = useState<UserRecord | null>(null);
  const [azureObjectId, setAzureObjectId] = useState('');
  const [gcpPrincipalEmail, setGcpPrincipalEmail] = useState('');
  const [savingIdentity, setSavingIdentity] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState({ email: '', display_name: '', password: '', role: 'student' as Role });
  const [creating, setCreating] = useState(false);
  const [passwordUser, setPasswordUser] = useState<UserRecord | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);
  const [resettingId, setResettingId] = useState<string | null>(null);

  const generatePassword = () => {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const bytes = crypto.getRandomValues(new Uint32Array(14));
    return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('') + '7a';
  };

  const callAdminUsers = async (payload: Record<string, unknown>) => {
    const { data, error } = await supabase.functions.invoke('admin-users', { body: payload });
    if (error) {
      let message = error.message;
      try {
        const ctx = (error as { context?: Response }).context;
        if (ctx) message = (await ctx.clone().json())?.error ?? message;
      } catch { /* keep original message */ }
      throw new Error(message);
    }
    return data as Record<string, unknown>;
  };

  const fetchUsers = async () => {
    const { data: profiles } = await supabase
      .from("profiles")
      .select("id, user_id, display_name, email, created_at, azure_object_id, gcp_principal_email");

    const { data: roles } = await supabase
      .from("user_roles")
      .select("user_id, role");

    if (profiles) {
      const roleMap = new Map(roles?.map(r => [r.user_id, r.role as Role]) ?? []);
      const merged: UserRecord[] = profiles.map(p => ({
        id: p.id,
        user_id: p.user_id,
        display_name: p.display_name,
        email: p.email,
        role: roleMap.get(p.user_id) ?? 'student',
        created_at: p.created_at,
        azure_object_id: p.azure_object_id ?? null,
        gcp_principal_email: p.gcp_principal_email ?? null,
      }));
      setUsers(merged);
    }
    setLoading(false);
  };

  const fetchActivityLogs = async () => {
    const { data } = await supabase
      .from("activity_logs")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(50);

    if (data) {
      // Enrich with user names from our local users state or fetch profiles
      const { data: profiles } = await supabase
        .from("profiles")
        .select("user_id, display_name");

      const nameMap = new Map(profiles?.map(p => [p.user_id, p.display_name]) ?? []);

      const enriched: ActivityLog[] = data.map(log => ({
        ...log,
        details: (log.details as { old_role?: string; new_role?: string }) ?? {},
        actor_name: nameMap.get(log.actor_id) ?? 'Unknown',
        target_name: nameMap.get(log.target_user_id) ?? 'Unknown',
      }));
      setActivityLogs(enriched);
    }
  };

  const fetchPendingInvitations = async () => {
    const { data } = await supabase
      .from("pending_invitations")
      .select("*")
      .eq("accepted", false)
      .order("created_at", { ascending: false });

    if (data) {
      setPendingInvitations(data as PendingInvitation[]);
    }
  };

  useEffect(() => {
    fetchUsers();
    fetchActivityLogs();
    fetchPendingInvitations();

    const profilesChannel = supabase
      .channel('user-mgmt-profiles')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, () => fetchUsers())
      .subscribe();

    const rolesChannel = supabase
      .channel('user-mgmt-roles')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'user_roles' }, () => fetchUsers())
      .subscribe();

    const logsChannel = supabase
      .channel('user-mgmt-logs')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'activity_logs' }, () => fetchActivityLogs())
      .subscribe();

    return () => {
      supabase.removeChannel(profilesChannel);
      supabase.removeChannel(rolesChannel);
      supabase.removeChannel(logsChannel);
    };
  }, []);

  const filtered = users.filter(u => {
    const matchSearch = u.display_name.toLowerCase().includes(search.toLowerCase()) ||
      (u.email?.toLowerCase().includes(search.toLowerCase()) ?? false);
    if (tab === 'all') return matchSearch;
    return matchSearch && u.role === tab;
  });

  const counts = {
    all: users.length,
    admin: users.filter(u => u.role === 'admin').length,
    instructor: users.filter(u => u.role === 'instructor').length,
    student: users.filter(u => u.role === 'student').length,
  };

  const changeRole = async (userId: string, newRole: Role) => {
    // Get old role first
    const targetUser = users.find(u => u.user_id === userId);
    const oldRole = targetUser?.role ?? 'student';

    if (oldRole === newRole) return;

    const { error } = await supabase
      .from("user_roles")
      .update({ role: newRole })
      .eq("user_id", userId);

    if (error) {
      toast({ title: "Error", description: error.message, variant: "destructive" });
      return;
    }

    // Log the activity
    if (user) {
      await supabase.from("activity_logs").insert({
        actor_id: user.id,
        target_user_id: userId,
        action: "role_change",
        details: { old_role: oldRole, new_role: newRole },
      });
    }

    toast({ title: "Role updated", description: `User role changed from ${oldRole} to ${newRole}.` });
  };

  const openIdentityDialog = (u: UserRecord) => {
    setIdentityUser(u);
    setAzureObjectId(u.azure_object_id ?? '');
    setGcpPrincipalEmail(u.gcp_principal_email ?? '');
  };

  const saveCloudIdentity = async () => {
    if (!identityUser) return;
    const gcpEmail = gcpPrincipalEmail.trim();
    if (gcpEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(gcpEmail)) {
      toast({ title: "Invalid GCP principal email", description: "Enter the learner's Google account email, e.g. learner@example.com.", variant: "destructive" });
      return;
    }
    setSavingIdentity(true);
    const before = {
      azure_object_id: identityUser.azure_object_id,
      gcp_principal_email: identityUser.gcp_principal_email,
    };
    const after = {
      azure_object_id: azureObjectId.trim() || null,
      gcp_principal_email: gcpEmail || null,
    };
    const { error } = await supabase
      .from("profiles")
      .update(after)
      .eq("user_id", identityUser.user_id);
    if (!error) {
      await supabase.functions.invoke("readiness-admin", {
        body: { action: "record_identity_change", user_id: identityUser.user_id, before, after },
      }).catch(() => undefined);
    }
    setSavingIdentity(false);
    if (error) {
      toast({ title: "Error", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Cloud identity updated", description: "Azure and GCP access can now use this user's cloud identities." });
    setIdentityUser(null);
    setAzureObjectId('');
    setGcpPrincipalEmail('');
    fetchUsers();
  };

  const handleInvite = async () => {
    if (!inviteForm.email.trim() || !user) return;
    setInviting(true);
    try {
      await callAdminUsers({
        action: 'invite',
        email: inviteForm.email.trim().toLowerCase(),
        role: inviteForm.role,
      });
      toast({
        title: "Invitation sent",
        description: `${inviteForm.email} will receive an email invite and join as ${inviteForm.role}.`,
      });
      setDialogOpen(false);
      setInviteForm({ email: '', role: 'student' });
      fetchPendingInvitations();
    } catch (e) {
      toast({ title: "Invite failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setInviting(false);
    }
  };

  const handleCreateUser = async () => {
    if (!createForm.email.trim() || !createForm.password) return;
    setCreating(true);
    try {
      await callAdminUsers({
        action: 'create',
        email: createForm.email.trim().toLowerCase(),
        password: createForm.password,
        display_name: createForm.display_name.trim() || undefined,
        role: createForm.role,
      });
      toast({
        title: "User created",
        description: `${createForm.email} can sign in now with the password you set.`,
      });
      setCreateOpen(false);
      setCreateForm({ email: '', display_name: '', password: '', role: 'student' });
      fetchUsers();
    } catch (e) {
      toast({ title: "Could not create user", description: (e as Error).message, variant: "destructive" });
    } finally {
      setCreating(false);
    }
  };

  const sendPasswordReset = async (u: UserRecord) => {
    if (!u.email) {
      return toast({ title: "No email on file", description: "This user has no email address to reset.", variant: "destructive" });
    }
    setResettingId(u.user_id);
    try {
      await callAdminUsers({ action: 'reset', email: u.email, user_id: u.user_id });
      toast({ title: "Reset email sent", description: `A password reset link is on its way to ${u.email}.` });
    } catch (e) {
      toast({ title: "Reset failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setResettingId(null);
    }
  };

  const savePassword = async () => {
    if (!passwordUser) return;
    setSavingPassword(true);
    try {
      await callAdminUsers({
        action: 'password',
        user_id: passwordUser.user_id,
        email: passwordUser.email,
        password: newPassword,
      });
      toast({ title: "Password updated", description: `${passwordUser.email} can sign in with the new password.` });
      setPasswordUser(null);
      setNewPassword('');
    } catch (e) {
      toast({ title: "Could not set password", description: (e as Error).message, variant: "destructive" });
    } finally {
      setSavingPassword(false);
    }
  };

  const cancelInvitation = async (id: string) => {
    const { error } = await supabase.from("pending_invitations").delete().eq("id", id);
    if (error) {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    } else {
      toast({ title: "Invitation cancelled" });
      fetchPendingInvitations();
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold text-foreground">User Management</h1>
            <p className="text-sm text-muted-foreground mt-1">
              {loading ? "Loading…" : `${users.length} users across ${counts.admin} admins, ${counts.instructor} instructors, ${counts.student} students`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => setDialogOpen(true)} className="gap-2">
              <Mail className="h-4 w-4" /> Invite User
            </Button>
            <Button onClick={() => setCreateOpen(true)} className="gap-2">
              <UserPlus className="h-4 w-4" /> Create User
            </Button>
          </div>
        </div>

        {/* Role summary cards */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          {(['admin', 'instructor', 'student'] as Role[]).map(role => {
            const cfg = roleConfig[role];
            const Icon = cfg.icon;
            return (
              <motion.div key={role} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}
                className="rounded-xl border border-border bg-card p-4 flex items-center gap-4">
                <div className={cn("h-10 w-10 rounded-lg flex items-center justify-center", cfg.bg)}>
                  <Icon className={cn("h-5 w-5", cfg.color)} />
                </div>
                <div>
                  <p className="text-2xl font-mono font-bold text-foreground">{counts[role]}</p>
                  <p className="text-xs text-muted-foreground">{cfg.label}s</p>
                </div>
              </motion.div>
            );
          })}
        </div>

        {/* Main tabs: Users / Activity Log / Pending Invitations */}
        <Tabs value={mainTab} onValueChange={setMainTab}>
          <TabsList>
            <TabsTrigger value="users" className="gap-1.5"><Users className="h-3.5 w-3.5" /> Users</TabsTrigger>
            <TabsTrigger value="activity" className="gap-1.5"><History className="h-3.5 w-3.5" /> Activity Log</TabsTrigger>
            <TabsTrigger value="invitations" className="gap-1.5">
              <Mail className="h-3.5 w-3.5" /> Pending ({pendingInvitations.length})
            </TabsTrigger>
          </TabsList>

          {/* Users Tab */}
          <TabsContent value="users">
            {!loading && users.length === 0 ? (
              <EmptyState
                icon={Users}
                title="No users yet"
                description="Users will appear here automatically when they sign up."
                hint="Share the login page URL with your team to get started."
              />
            ) : (
              <Tabs value={tab} onValueChange={setTab}>
                <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                  <TabsList>
                    <TabsTrigger value="all">All ({counts.all})</TabsTrigger>
                    <TabsTrigger value="admin">Admins</TabsTrigger>
                    <TabsTrigger value="instructor">Instructors</TabsTrigger>
                    <TabsTrigger value="student">Students</TabsTrigger>
                  </TabsList>
                  <div className="relative flex-1 max-w-xs">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                    <Input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search users..." className="pl-9" />
                  </div>
                </div>

                <TabsContent value={tab} className="mt-4">
                  <div className="rounded-xl border border-border bg-card overflow-hidden">
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="border-b border-border bg-muted/30">
                            <th className="text-left p-3 font-medium text-muted-foreground">User</th>
                            <th className="text-left p-3 font-medium text-muted-foreground hidden sm:table-cell">Role</th>
                            <th className="text-left p-3 font-medium text-muted-foreground hidden md:table-cell">Joined</th>
                            <th className="text-right p-3 font-medium text-muted-foreground">Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filtered.map((u, i) => {
                            const cfg = roleConfig[u.role];
                            const initials = u.display_name.split(' ').map(n => n[0]).join('').toUpperCase();
                            return (
                              <motion.tr key={u.id} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: i * 0.02 }}
                                className="border-b border-border last:border-0 hover:bg-muted/20 transition-colors">
                                <td className="p-3">
                                  <div className="flex items-center gap-3">
                                    <Avatar className="h-8 w-8">
                                      <AvatarFallback className="text-xs bg-muted">{initials}</AvatarFallback>
                                    </Avatar>
                                    <div>
                                      <p className="font-medium text-foreground">{u.display_name}</p>
                                      <p className="text-xs text-muted-foreground">{u.email}</p>
                                    </div>
                                  </div>
                                </td>
                                <td className="p-3 hidden sm:table-cell">
                                  <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium uppercase", cfg.bg, cfg.color)}>
                                    {cfg.label}
                                  </span>
                                </td>
                                <td className="p-3 text-muted-foreground hidden md:table-cell">
                                  {new Date(u.created_at).toLocaleDateString()}
                                </td>
                                <td className="p-3 text-right">
                                  <DropdownMenu>
                                    <DropdownMenuTrigger asChild>
                                      <button className="p-1 rounded hover:bg-muted transition-colors" aria-label={`Actions for ${u.display_name}`}>
                                        <MoreVertical className="h-4 w-4 text-muted-foreground" />
                                      </button>
                                    </DropdownMenuTrigger>
                                    <DropdownMenuContent align="end">
                                      <DropdownMenuItem onClick={() => openIdentityDialog(u)} className="gap-2">
                                        <KeyRound className="h-3.5 w-3.5" /> Cloud identity
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        onClick={() => sendPasswordReset(u)}
                                        disabled={resettingId === u.user_id || !u.email}
                                        className="gap-2"
                                      >
                                        <Send className="h-3.5 w-3.5" />
                                        {resettingId === u.user_id ? "Sending…" : "Send password reset"}
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        onClick={() => { setPasswordUser(u); setNewPassword(''); }}
                                        className="gap-2"
                                      >
                                        <LockKeyhole className="h-3.5 w-3.5" /> Set password
                                      </DropdownMenuItem>
                                      {u.user_id !== user?.id && (
                                        <>
                                          <DropdownMenuItem onClick={() => changeRole(u.user_id, 'admin')}>Set as Admin</DropdownMenuItem>
                                          <DropdownMenuItem onClick={() => changeRole(u.user_id, 'instructor')}>Set as Instructor</DropdownMenuItem>
                                          <DropdownMenuItem onClick={() => changeRole(u.user_id, 'student')}>Set as Student</DropdownMenuItem>
                                        </>
                                      )}
                                    </DropdownMenuContent>
                                  </DropdownMenu>
                                </td>
                              </motion.tr>
                            );
                          })}
                          {filtered.length === 0 && (
                            <tr>
                              <td colSpan={4} className="p-8 text-center text-muted-foreground">
                                No users match your search.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </TabsContent>
              </Tabs>
            )}
          </TabsContent>

          {/* Activity Log Tab */}
          <TabsContent value="activity">
            <div className="rounded-xl border border-border bg-card overflow-hidden">
              {activityLogs.length === 0 ? (
                <div className="p-8 text-center text-muted-foreground">
                  <History className="h-8 w-8 mx-auto mb-2 opacity-40" />
                  <p className="font-medium">No activity yet</p>
                  <p className="text-xs mt-1">Role changes will be logged here in real time.</p>
                </div>
              ) : (
                <div className="divide-y divide-border">
                  {activityLogs.map((log, i) => {
                    const oldCfg = log.details.old_role ? roleConfig[log.details.old_role as Role] : null;
                    const newCfg = log.details.new_role ? roleConfig[log.details.new_role as Role] : null;
                    return (
                      <motion.div key={log.id} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: i * 0.02 }}
                        className="p-4 flex items-start gap-3">
                        <div className="h-8 w-8 rounded-full bg-muted flex items-center justify-center flex-shrink-0 mt-0.5">
                          <Shield className="h-4 w-4 text-muted-foreground" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm text-foreground">
                            <span className="font-medium">{log.actor_name}</span>
                            {' changed role of '}
                            <span className="font-medium">{log.target_name}</span>
                          </p>
                          <div className="flex items-center gap-2 mt-1">
                            {oldCfg && (
                              <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium uppercase", oldCfg.bg, oldCfg.color)}>
                                {oldCfg.label}
                              </span>
                            )}
                            <ArrowRight className="h-3 w-3 text-muted-foreground" />
                            {newCfg && (
                              <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium uppercase", newCfg.bg, newCfg.color)}>
                                {newCfg.label}
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-muted-foreground mt-1 flex items-center gap-1">
                            <Clock className="h-3 w-3" />
                            {new Date(log.created_at).toLocaleString()}
                          </p>
                        </div>
                      </motion.div>
                    );
                  })}
                </div>
              )}
            </div>
          </TabsContent>

          {/* Pending Invitations Tab */}
          <TabsContent value="invitations">
            <div className="rounded-xl border border-border bg-card overflow-hidden">
              {pendingInvitations.length === 0 ? (
                <div className="p-8 text-center text-muted-foreground">
                  <Mail className="h-8 w-8 mx-auto mb-2 opacity-40" />
                  <p className="font-medium">No pending invitations</p>
                  <p className="text-xs mt-1">Invite users to pre-assign their role before they sign up.</p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/30">
                        <th className="text-left p-3 font-medium text-muted-foreground">Email</th>
                        <th className="text-left p-3 font-medium text-muted-foreground">Pre-assigned Role</th>
                        <th className="text-left p-3 font-medium text-muted-foreground hidden sm:table-cell">Invited</th>
                        <th className="text-right p-3 font-medium text-muted-foreground">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pendingInvitations.map((inv) => {
                        const cfg = roleConfig[inv.role];
                        return (
                          <tr key={inv.id} className="border-b border-border last:border-0 hover:bg-muted/20 transition-colors">
                            <td className="p-3 font-medium text-foreground">{inv.email}</td>
                            <td className="p-3">
                              <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium uppercase", cfg.bg, cfg.color)}>
                                {cfg.label}
                              </span>
                            </td>
                            <td className="p-3 text-muted-foreground hidden sm:table-cell">
                              {new Date(inv.created_at).toLocaleDateString()}
                            </td>
                            <td className="p-3 text-right">
                              <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => cancelInvitation(inv.id)}>
                                Cancel
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </TabsContent>
        </Tabs>

        {/* Invite Dialog */}
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>Invite User</DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-2">
              <div className="space-y-2">
                <Label>Email Address</Label>
                <div className="relative">
                  <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                  <Input value={inviteForm.email} onChange={e => setInviteForm({ ...inviteForm, email: e.target.value })}
                    placeholder="user@example.com" className="pl-9" type="email" />
                </div>
              </div>
              <div className="space-y-2">
                <Label>Role</Label>
                <Select value={inviteForm.role} onValueChange={v => setInviteForm({ ...inviteForm, role: v as Role })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="admin">Admin</SelectItem>
                    <SelectItem value="instructor">Instructor</SelectItem>
                    <SelectItem value="student">Student</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <p className="text-xs text-muted-foreground">
                An invitation email is sent immediately. When they accept and sign up, they're automatically assigned the selected role instead of the default student role.
              </p>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setDialogOpen(false)}>Cancel</Button>
              <Button onClick={handleInvite} disabled={!inviteForm.email.trim() || inviting}>
                {inviting ? "Sending…" : "Send Invitation"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Create User Dialog */}
        <Dialog open={createOpen} onOpenChange={setCreateOpen}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>Create User</DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-2">
              <div className="space-y-2">
                <Label htmlFor="create-email">Email Address</Label>
                <div className="relative">
                  <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                  <Input id="create-email" type="email" className="pl-9" placeholder="user@example.com"
                    value={createForm.email} onChange={e => setCreateForm({ ...createForm, email: e.target.value })} />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="create-name">Display Name</Label>
                <Input id="create-name" placeholder="Optional"
                  value={createForm.display_name} onChange={e => setCreateForm({ ...createForm, display_name: e.target.value })} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="create-password">Password</Label>
                <div className="flex gap-2">
                  <Input id="create-password" type="text" placeholder="At least 10 characters, letters + numbers"
                    value={createForm.password} onChange={e => setCreateForm({ ...createForm, password: e.target.value })} />
                  <Button type="button" variant="outline" size="icon" aria-label="Generate password"
                    onClick={() => setCreateForm({ ...createForm, password: generatePassword() })}>
                    <RefreshCw className="h-4 w-4" />
                  </Button>
                </div>
              </div>
              <div className="space-y-2">
                <Label>Role</Label>
                <Select value={createForm.role} onValueChange={v => setCreateForm({ ...createForm, role: v as Role })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="admin">Admin</SelectItem>
                    <SelectItem value="instructor">Instructor</SelectItem>
                    <SelectItem value="student">Student</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <p className="text-xs text-muted-foreground">
                The account is created and confirmed immediately. Share the password securely — it is only shown here.
              </p>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setCreateOpen(false)}>Cancel</Button>
              <Button onClick={handleCreateUser} disabled={creating || !createForm.email.trim() || createForm.password.length < 10}>
                {creating ? "Creating…" : "Create User"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Set Password Dialog */}
        <Dialog open={!!passwordUser} onOpenChange={(o) => { if (!o) { setPasswordUser(null); setNewPassword(''); } }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>Set Password</DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-2">
              <p className="text-sm text-muted-foreground">
                Set a new password for <span className="text-foreground font-medium">{passwordUser?.email ?? passwordUser?.display_name}</span>.
              </p>
              <div className="space-y-2">
                <Label htmlFor="new-password">New Password</Label>
                <div className="flex gap-2">
                  <Input id="new-password" type="text" placeholder="At least 10 characters, letters + numbers"
                    value={newPassword} onChange={e => setNewPassword(e.target.value)} />
                  <Button type="button" variant="outline" size="icon" aria-label="Generate password"
                    onClick={() => setNewPassword(generatePassword())}>
                    <RefreshCw className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => { setPasswordUser(null); setNewPassword(''); }}>Cancel</Button>
              <Button onClick={savePassword} disabled={savingPassword || newPassword.length < 10}>
                {savingPassword ? "Saving…" : "Update Password"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Cloud identity dialog */}
        <Dialog open={!!identityUser} onOpenChange={(o) => { if (!o) { setIdentityUser(null); setAzureObjectId(''); setGcpPrincipalEmail(''); } }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2"><KeyRound className="h-4 w-4 text-primary" /> Cloud Identity</DialogTitle>
            </DialogHeader>
            <div className="space-y-4">
              <div className="rounded-lg border border-border bg-muted/20 p-3">
                <p className="text-sm font-medium text-foreground">{identityUser?.display_name || identityUser?.email}</p>
                <p className="text-xs text-muted-foreground">{identityUser?.email}</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="azure-object-id">Azure Object ID</Label>
                <Input
                  id="azure-object-id"
                  value={azureObjectId}
                  onChange={(e) => setAzureObjectId(e.target.value)}
                  placeholder="00000000-0000-0000-0000-000000000000"
                  className="font-mono text-xs"
                />
                <p className="text-xs text-muted-foreground">
                  Required for Azure Cloud Access because the platform creates a temporary RBAC assignment for this Entra ID user.
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="gcp-principal-email">GCP Principal Email</Label>
                <Input
                  id="gcp-principal-email"
                  value={gcpPrincipalEmail}
                  onChange={(e) => setGcpPrincipalEmail(e.target.value)}
                  placeholder="learner@example.com"
                  className="font-mono text-xs"
                />
                <p className="text-xs text-muted-foreground">
                  Required only for GCP templates that grant a learner IAM role — the time-boxed grant targets this Google identity.
                  Templates that only mint a lab service account token work without it.
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/10 p-3 text-xs text-muted-foreground">
                AWS access does not require a per-user object ID. Assign the user to an AWS access template from Cloud Access Catalogue.
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => { setIdentityUser(null); setAzureObjectId(''); setGcpPrincipalEmail(''); }}>Cancel</Button>
              <Button onClick={saveCloudIdentity} disabled={savingIdentity}>Save Identity</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

    </DashboardLayout>
  );
}
