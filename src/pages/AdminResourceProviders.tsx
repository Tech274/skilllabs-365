import { useEffect, useMemo, useState } from "react";
import { motion } from "framer-motion";
import {
  Plus, Cloud, ShieldCheck, ShieldAlert, Loader2, Trash2, Pencil, PlugZap, Star, KeyRound,
} from "lucide-react";
import { DashboardLayout } from "@/components/DashboardLayout";
import { EmptyState } from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";
import { readFunctionErrorPayload, type EdgeFunctionErrorBody } from "@/lib/function-error";
import { PROVIDER_META, type CloudProvider } from "@/lib/cloud-access";

interface DependencyReport {
  account_id: string;
  lab_templates: { id: string; name: string; status: string | null }[];
  access_templates: { id: string; name: string; status: string | null }[];
  active_vms: { id: string; status: string; region: string | null; user_id: string | null; created_at: string }[];
  active_sessions: { id: string; vm_id: string | null; status: string; user_id: string | null; started_at: string }[];
  counts: Record<string, number>;
  blocking: boolean;
  summary: string;
}


interface ProviderAccount {
  id: string;
  provider: CloudProvider;
  slug: string;
  display_name: string;
  description: string | null;
  status: string;
  is_default: boolean;
  default_region: string | null;
  config: Record<string, unknown>;
  credential_keys: Record<string, boolean>;
  last_test_status: string | null;
  last_test_message: string | null;
  last_tested_at: string | null;
  readiness?: { ready: boolean; missing: { field: string; label: string }[] } | null;
}

interface SubnetOption { id: string; label: string }

interface SubnetReadiness {
  plan: "configured" | "discovered" | "create";
  subnetId: string | null;
  discoveredSubnetId: string | null;
  vnetCount: number;
  resourceGroup: string;
  region: string | null;
  permissions: { read: boolean; write: boolean; join: boolean; resourceGroupWrite: boolean };
  issues: { field: string; message: string; suggestion: string }[];
  ok: boolean;
  checkedAt: string;
}

interface SubscriptionStatus {
  ok: boolean;
  state: string | null;
  subscriptionId: string;
  displayName: string | null;
  code: string | null;
  message: string;
  setting: string | null;
  suggestion: string | null;
  checkedAt: string;
}

interface DryRunReport {
  ok: boolean;
  summary: string;
  region: string;
  subscription: { ok: boolean; state?: unknown; message: string };
  subnet: { subnetId: string; source: string; reuseReason: string } | null;
  networkPolicy: { nsgId: string | null; routeTableId: string | null; warnings: string[] } | null;
  blockers: { field: string; message: string; suggestion: string }[];
  warnings: string[];
  finishedAt: string;
}


interface AwsNetworkData {
  region: string;
  vpcs: { vpc_id: string; cidr: string; is_default: boolean; name: string | null }[];
  selected_vpc: string | null;
  subnets: { subnet_id: string; cidr: string; availability_zone: string; available_ips: number; map_public_ip: boolean; name: string | null }[];
  security_groups: { group_id: string; group_name: string; allows_rdp: boolean; allows_ssh: boolean }[];
  guidance: string[];
  credential_source?: string;
}


type CredField = { key: string; label: string; required: boolean };

const CONFIG_FIELDS: Record<string, { key: string; label: string; placeholder?: string }[]> = {
  azure: [
    { key: "subscription_id", label: "Subscription ID", placeholder: "00000000-0000-0000-0000-000000000000" },
    { key: "resource_group", label: "Resource Group (optional)", placeholder: "skilllabs-rg" },
    { key: "vm_admin_username", label: "VM Admin Username (optional)", placeholder: "labadmin" },
    { key: "key_vault_uri", label: "Key Vault URI (Key Vault auth mode)", placeholder: "https://my-vault.vault.azure.net" },
    { key: "key_vault_secret_name", label: "Key Vault Secret Name (optional)", placeholder: "lab-vm-admin-password" },
    { key: "managed_identity_id", label: "User-assigned Managed Identity ID (optional)", placeholder: "/subscriptions/.../userAssignedIdentities/<name>" },
    { key: "role_definition_id", label: "Role Definition ID (optional)", placeholder: "Reader by default" },
  ],
  aws: [
    { key: "default_role_arn", label: "Default Role ARN", placeholder: "arn:aws:iam::123456789012:role/LabAccess" },
    { key: "external_id", label: "External ID (optional)" },
    { key: "gateway_cidr", label: "Guacamole gateway CIDR (optional)", placeholder: "203.0.113.10/32" },
    { key: "default_instance_type", label: "Default instance type (optional)", placeholder: "t3.medium" },
    { key: "default_ami_id", label: "Default AMI ID (optional)", placeholder: "ami-0123456789abcdef0" },
    { key: "key_name", label: "EC2 key pair name (optional)" },
    { key: "instance_profile_arn", label: "Instance profile ARN (optional)", placeholder: "arn:aws:iam::123456789012:instance-profile/LabInstance" },
    { key: "cloudwatch_log_group", label: "CloudWatch log group (optional)", placeholder: "/skilllabs/labs" },
  ],

  gcp: [
    { key: "project_id", label: "Project ID" },
    { key: "lab_service_account", label: "Lab service account (required unless learner IAM role is set)", placeholder: "lab-runner@my-project.iam.gserviceaccount.com" },
    { key: "user_role", label: "Learner IAM role (required unless lab service account is set)", placeholder: "roles/viewer" },
  ],

};

const emptyForm = {
  id: "" as string | null,
  provider: "azure" as CloudProvider,
  display_name: "",
  description: "",
  default_region: "",
  status: "active",
  is_default: false,
  config: {} as Record<string, string>,
  credentials: {} as Record<string, string>,
};

export default function AdminResourceProviders() {
  const [accounts, setAccounts] = useState<ProviderAccount[]>([]);
  const [credFields, setCredFields] = useState<Record<string, CredField[]>>({});
  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [credBusyId, setCredBusyId] = useState<string | null>(null);
  const [awsNet, setAwsNet] = useState<AwsNetworkData | null>(null);
  const [loadingAwsNet, setLoadingAwsNet] = useState(false);

  const [testingId, setTestingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProviderAccount | null>(null);
  const [deps, setDeps] = useState<DependencyReport | null>(null);
  const [depsLoading, setDepsLoading] = useState(false);
  const [reassignTo, setReassignTo] = useState<string>("__detach__");
  const [reassignBusy, setReassignBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [subnets, setSubnets] = useState<SubnetOption[]>([]);
  const [loadingSubnets, setLoadingSubnets] = useState(false);
  const [checkingSubnet, setCheckingSubnet] = useState(false);
  const [subnetReadiness, setSubnetReadiness] = useState<SubnetReadiness | null>(null);

  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [subStatus, setSubStatus] = useState<Record<string, SubscriptionStatus>>({});
  const [subBusyId, setSubBusyId] = useState<string | null>(null);
  const [dryRuns, setDryRuns] = useState<Record<string, DryRunReport>>({});
  const [dryRunBusyId, setDryRunBusyId] = useState<string | null>(null);

  const call = async (payload: Record<string, unknown>) => {
    const { data, error } = await supabase.functions.invoke("cloud-provider-accounts", { body: payload });
    if (error) throw new Error(error.message);
    if (data?.error) throw new Error(String(data.error));
    return data;
  };

  const load = async () => {
    setLoading(true);
    try {
      const data = await call({ action: "list" });
      setAccounts(data.accounts ?? []);
      setCredFields(data.credential_fields ?? {});
    } catch (e) {
      toast({ title: "Failed to load resource providers", description: (e as Error).message, variant: "destructive" });
    }
    setLoading(false);
  };

  useEffect(() => { load(); }, []);

  const grouped = useMemo(() => {
    return accounts.reduce<Record<string, ProviderAccount[]>>((acc, a) => {
      (acc[a.provider] ||= []).push(a);
      return acc;
    }, {});
  }, [accounts]);

  const loadAwsNetwork = async (vpcOverride?: string) => {
    if (!form.id) {
      toast({ title: "Save the account first", description: "The VPC list is read using this account's credentials.", variant: "destructive" });
      return;
    }
    setLoadingAwsNet(true);
    try {
      const { data, error } = await supabase.functions.invoke("aws-network", {
        body: {
          action: "overview",
          account_id: form.id,
          region: form.default_region || undefined,
          vpc_id: vpcOverride ?? form.config.vpc_id ?? undefined,
        },
      });
      if (error) throw new Error(error.message);
      if (data?.error) throw new Error(String(data.error));
      setAwsNet(data as AwsNetworkData);
      if (!data.vpcs?.length) {
        toast({ title: "No VPCs found", description: `Region ${data.region} has no VPC — create one or pick another region.`, variant: "destructive" });
      }
    } catch (e) {
      toast({ title: "Could not read AWS network", description: (e as Error).message, variant: "destructive" });
    }
    setLoadingAwsNet(false);
  };

  /** Run the same automatic selection provisioning uses, and store the result. */
  const autoSelectAwsNetwork = async () => {
    if (!form.id) {
      toast({ title: "Save the account first", variant: "destructive" });
      return;
    }
    setLoadingAwsNet(true);
    try {
      const { data, error } = await supabase.functions.invoke("aws-network", {
        body: { action: "ensure", account_id: form.id, region: form.default_region || undefined, vpc_id: form.config.vpc_id || undefined },
      });
      if (error) throw new Error(error.message);
      if (data?.error) throw new Error(String(data.error));
      const net = data.network as { vpcId: string; subnetId: string; securityGroupId: string; guidance: string[] };
      setForm((f) => ({
        ...f,
        config: { ...f.config, vpc_id: net.vpcId, subnet_id: net.subnetId, security_group_id: net.securityGroupId },
      }));
      toast({ title: "Network selected", description: net.guidance?.[0] ?? `Subnet ${net.subnetId} with security group ${net.securityGroupId}.` });
      await loadAwsNetwork(net.vpcId);
    } catch (e) {
      toast({ title: "Auto-select failed", description: (e as Error).message, variant: "destructive" });
    }
    setLoadingAwsNet(false);
  };


  const loadSubnets = async () => {
    if (!form.id) {
      toast({ title: "Save the account first", description: "Subnets are read using this account's credentials.", variant: "destructive" });
      return;
    }
    setLoadingSubnets(true);
    try {
      const data = await call({ action: "list_subnets", id: form.id });
      const options: SubnetOption[] = [];
      for (const v of data.vnets ?? []) {
        for (const sn of v.subnets ?? []) {
          options.push({ id: sn.id, label: `${v.name} / ${sn.name} — ${sn.addressPrefix ?? "?"} (${v.location})` });
        }
      }
      setSubnets(options);
      if (!options.length) toast({ title: "No subnets found", description: "Create a virtual network in this subscription first.", variant: "destructive" });
    } catch (e) {
      toast({ title: "Could not read subnets", description: (e as Error).message, variant: "destructive" });
    }
    setLoadingSubnets(false);
  };

  const checkSubnetReadiness = async () => {
    if (!form.id) {
      toast({ title: "Save the account first", description: "Permissions are checked with this account's credentials.", variant: "destructive" });
      return;
    }
    setCheckingSubnet(true);
    try {
      const data = await call({ action: "check_subnet_readiness", id: form.id });
      setSubnetReadiness(data.readiness as SubnetReadiness);
    } catch (e) {
      setSubnetReadiness(null);
      toast({ title: "Readiness check failed", description: (e as Error).message, variant: "destructive" });
    }
    setCheckingSubnet(false);
  };

  const checkSubscription = async (id: string) => {
    setSubBusyId(id);
    try {
      const data = await call({ action: "subscription_status", id });
      setSubStatus((prev) => ({ ...prev, [id]: data.status as SubscriptionStatus }));
      await load();
    } catch (e) {
      toast({ title: "Subscription check failed", description: (e as Error).message, variant: "destructive" });
    }
    setSubBusyId(null);
  };

  const runDryRun = async (id: string) => {
    setDryRunBusyId(id);
    try {
      const data = await call({ action: "dry_run", id });
      const report = data.report as DryRunReport;
      setDryRuns((prev) => ({ ...prev, [id]: report }));
      toast({
        title: report.ok ? "Dry run passed" : "Dry run found blockers",
        description: report.summary,
        variant: report.ok ? undefined : "destructive",
      });
    } catch (e) {
      toast({ title: "Dry run failed", description: (e as Error).message, variant: "destructive" });
    }
    setDryRunBusyId(null);
  };




  const validate = () => {
    const errors: Record<string, string> = {};
    if (!form.display_name.trim()) errors.display_name = "Name is required.";
    const existing = accounts.find((a) => a.id === form.id);
    const credSet = (k: string) => Boolean(form.credentials[k]?.trim() || existing?.credential_keys?.[k]);
    if (form.provider === "aws") {
      if (!credSet("access_key_id")) errors.access_key_id = "AWS Access Key ID is required.";
      if (!credSet("secret_access_key")) errors.secret_access_key = "AWS Secret Access Key is required.";
      if (!form.config.default_role_arn?.trim()) {
        errors.default_role_arn = "Default Role ARN is required so lab sessions can assume a scoped role.";
      } else if (!/^arn:aws[a-z-]*:iam::\d{12}:role\/.+/.test(form.config.default_role_arn.trim())) {
        errors.default_role_arn = "Enter a full role ARN, e.g. arn:aws:iam::123456789012:role/LabAccess.";
      }
    }
    if (form.provider === "azure") {
      const cfg = form.config;
      if (!cfg.subscription_id?.trim()) errors.subscription_id = "Subscription ID is required.";
      if (!credSet("tenant_id")) errors.tenant_id = "Directory (tenant) ID is required.";
      if (!credSet("client_id")) errors.client_id = "Application (client) ID is required.";
      if (!credSet("client_secret")) errors.client_secret = "Client Secret Value is required.";
      // Subnet ID is optional — provisioning discovers or creates a subnet when it is blank.
      const mode = cfg.vm_auth_mode || "password";
      if (mode === "password" && !credSet("vm_admin_password")) {
        errors.vm_admin_password = "VM Admin Password is required for password auth mode.";
      }
      if (mode === "key_vault" && !cfg.key_vault_uri?.trim()) {
        errors.key_vault_uri = "Key Vault URI is required for Key Vault auth mode.";
      }
    }
    setFormErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const openCreate = () => { setForm({ ...emptyForm, config: { vm_auth_mode: "password" }, credentials: {} }); setSubnets([]); setAwsNet(null); setFormErrors({}); setDialogOpen(true); };

  const openEdit = (a: ProviderAccount) => {
    setForm({
      id: a.id,
      provider: a.provider,
      display_name: a.display_name,
      description: a.description ?? "",
      default_region: a.default_region ?? "",
      status: a.status,
      is_default: a.is_default,
      config: Object.fromEntries(Object.entries(a.config ?? {}).map(([k, v]) => [k, String(v ?? "")])),
      credentials: {},
    });
    setSubnets([]);
    setAwsNet(null);

    setFormErrors({});
    setDialogOpen(true);
  };

  const save = async () => {
    if (!validate()) {
      toast({
        title: "Fix the highlighted fields",
        description: form.provider === "aws"
          ? "AWS lab access needs these values."
          : "Azure lab provisioning needs these values.",
        variant: "destructive",
      });
      return;
    }
    setSaving(true);
    try {
      await call({
        action: form.id ? "update" : "create",
        id: form.id,
        provider: form.provider,
        display_name: form.display_name,
        description: form.description,
        default_region: form.default_region,
        status: form.status,
        is_default: form.is_default,
        config: form.config,
        credentials: form.credentials,
      });
      toast({ title: form.id ? "Provider updated" : "Provider added" });
      setDialogOpen(false);
      await load();
    } catch (e) {
      toast({ title: "Save failed", description: (e as Error).message, variant: "destructive" });
    }
    setSaving(false);
  };

  const test = async (id: string) => {
    setTestingId(id);
    try {
      const data = await call({ action: "test", id });
      const ok = data?.result?.ok;
      toast({
        title: ok ? "Connection successful" : "Connection failed",
        description: data?.result?.message,
        variant: ok ? undefined : "destructive",
      });
      await load();
    } catch (e) {
      toast({ title: "Test failed", description: (e as Error).message, variant: "destructive" });
    }
    setTestingId(null);
  };

  const validateCreds = async (id: string) => {
    setCredBusyId(id);
    try {
      const data = await call({ action: "validate_credentials", id });
      const v = data?.validation;
      toast({
        title: v?.ok ? "Credentials valid" : "Credentials need attention",
        description: v?.issues?.length
          ? v.issues.map((i: { message: string }) => i.message).join(" ")
          : `Auth mode: ${v?.authMode ?? "unknown"}`,
        variant: v?.ok ? undefined : "destructive",
      });
      await load();
    } catch (e) {
      toast({ title: "Validation failed", description: (e as Error).message, variant: "destructive" });
    }
    setCredBusyId(null);
  };

  const rotateCreds = async (id: string) => {
    setCredBusyId(id);
    try {
      const data = await call({ action: "rotate_credential", id });
      toast({
        title: "Credential rotated",
        description: `New VM admin secret stored (${data?.rotation?.mode}).`,
      });
      await load();
    } catch (e) {
      toast({ title: "Rotation failed", description: (e as Error).message, variant: "destructive" });
    }
    setCredBusyId(null);
  };

  const openDeleteDialog = async (account: ProviderAccount) => {
    setDeleteTarget(account);
    setDeps(null);
    setReassignTo("__detach__");
    setDepsLoading(true);
    try {
      const data = await call({ action: "dependencies", id: account.id });
      setDeps(data.dependencies as DependencyReport);
    } catch (e) {
      toast({ title: "Failed to load dependencies", description: (e as Error).message, variant: "destructive" });
    }
    setDepsLoading(false);
  };

  const refreshDeps = async (id: string) => {
    setDepsLoading(true);
    try {
      const data = await call({ action: "dependencies", id });
      setDeps(data.dependencies as DependencyReport);
    } catch (e) {
      toast({ title: "Failed to load dependencies", description: (e as Error).message, variant: "destructive" });
    }
    setDepsLoading(false);
  };

  const reassignTemplates = async () => {
    if (!deleteTarget) return;
    setReassignBusy(true);
    try {
      const data = await call({
        action: "reassign_templates",
        id: deleteTarget.id,
        target_account_id: reassignTo === "__detach__" ? null : reassignTo,
      });
      const moved = (data?.moved ?? {}) as Record<string, number>;
      toast({
        title: reassignTo === "__detach__" ? "Templates detached" : "Templates reassigned",
        description: `${moved.lab_templates ?? 0} lab template(s), ${moved.access_templates ?? 0} access template(s) updated.`,
      });
      setDeps((data?.dependencies as DependencyReport) ?? null);
      await load();
    } catch (e) {
      toast({ title: "Reassign failed", description: (e as Error).message, variant: "destructive" });
    }
    setReassignBusy(false);
  };

  const remove = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const { data, error } = await supabase.functions.invoke("cloud-provider-accounts", {
        body: { action: "delete", id: deleteTarget.id },
      });
      const payload = await readFunctionErrorPayload(error, data) as
        (EdgeFunctionErrorBody & { dependencies?: DependencyReport }) | null;
      if (payload?.error) {
        if (payload.dependencies) setDeps(payload.dependencies);
        toast({ title: "Delete blocked", description: payload.error, variant: "destructive" });
        setDeleting(false);
        return;
      }
      if (error) throw new Error(error.message);
      toast({ title: "Provider removed" });
      setDeleteTarget(null);
      setDeps(null);
      await load();
    } catch (e) {
      toast({ title: "Delete failed", description: (e as Error).message, variant: "destructive" });
    }
    setDeleting(false);
  };


  const providerCreds = credFields[form.provider] ?? [];
  const providerConfig = CONFIG_FIELDS[form.provider] ?? [];

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Resource Providers</h1>
            <p className="text-sm text-muted-foreground">
              Register multiple cloud subscriptions and accounts used to issue public cloud lab access.
            </p>
          </div>
          <Button onClick={openCreate} className="gap-2">
            <Plus className="h-4 w-4" /> Add provider account
          </Button>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-24 text-muted-foreground">
            <Loader2 className="h-6 w-6 animate-spin" />
          </div>
        ) : accounts.length === 0 ? (
          <EmptyState
            icon={Cloud}
            title="No cloud accounts yet"
            description="Add an Azure subscription, AWS account, or another cloud provider to start issuing lab access."
            hint="Use the Add provider account button above."
          />
        ) : (
          <div className="space-y-8">
            {Object.entries(grouped).map(([provider, list]) => {
              const meta = PROVIDER_META[provider as CloudProvider];
              return (
                <div key={provider} className="space-y-3">
                  <div className="flex items-center gap-2">
                    <Cloud className={`h-4 w-4 ${meta?.color ?? ""}`} />
                    <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                      {meta?.label ?? provider}
                    </h2>
                    <Badge variant="outline">{list.length}</Badge>
                  </div>
                  <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                    {list.map((a, i) => (
                      <motion.div
                        key={a.id}
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ delay: i * 0.03 }}
                      >
                        <Card className={`h-full border ${meta?.bg ?? ""}`}>
                          <CardHeader className="pb-3">
                            <div className="flex items-start justify-between gap-2">
                              <div>
                                <CardTitle className="flex items-center gap-2 text-base">
                                  {a.display_name}
                                  {a.is_default && <Star className="h-3.5 w-3.5 fill-primary text-primary" />}
                                </CardTitle>
                                <CardDescription className="font-mono text-xs">{a.slug}</CardDescription>
                              </div>
                              <Badge variant={a.status === "active" ? "default" : "secondary"}>{a.status}</Badge>
                            </div>
                          </CardHeader>
                          <CardContent className="space-y-3 text-sm">
                            {a.description && <p className="text-muted-foreground">{a.description}</p>}
                            <div className="space-y-1 text-xs text-muted-foreground">
                              {Object.entries(a.config ?? {}).slice(0, 3).map(([k, v]) => (
                                <div key={k} className="flex justify-between gap-2">
                                  <span>{k}</span>
                                  <span className="truncate font-mono text-foreground/80">{String(v)}</span>
                                </div>
                              ))}
                              <div className="flex justify-between gap-2">
                                <span>region</span>
                                <span className="font-mono text-foreground/80">{a.default_region || "—"}</span>
                              </div>
                            </div>
                            {a.readiness && !a.readiness.ready && (
                              <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs text-destructive">
                                <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>
                                  Lab launches are blocked — missing: {a.readiness.missing.map((m) => m.label).join(", ")}
                                </span>
                              </div>
                            )}
                            {a.readiness?.ready && (
                              <Badge variant="outline" className="gap-1 text-[10px] border-success/40 text-success">
                                <ShieldCheck className="h-3 w-3" /> Ready for lab VMs
                              </Badge>
                            )}
                            <div className="flex flex-wrap gap-1">
                              {Object.entries(a.credential_keys ?? {}).filter(([, set]) => set).map(([k]) => (
                                <Badge key={k} variant="outline" className="text-[10px]">{k} set</Badge>
                              ))}
                            </div>
                            <div className={`flex items-start gap-2 rounded-md border p-2 text-xs ${
                              a.last_test_status === "ok"
                                ? "border-success/30 bg-success/5 text-success"
                                : a.last_test_status
                                  ? "border-destructive/30 bg-destructive/5 text-destructive"
                                  : "border-border text-muted-foreground"
                            }`}>
                              {a.last_test_status === "ok"
                                ? <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                : <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                              <span className="break-words">
                                {a.last_test_message || "Not tested yet."}
                              </span>
                            </div>

                            {a.provider === "azure" && (subStatus[a.id] || dryRuns[a.id]) && (
                              <div className="space-y-2">
                                {subStatus[a.id] && (
                                  <div className={`rounded-md border p-2 text-[11px] space-y-1 ${
                                    subStatus[a.id].ok
                                      ? "border-success/30 bg-success/5"
                                      : "border-destructive/30 bg-destructive/5"
                                  }`}>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <Badge variant="outline" className={subStatus[a.id].ok ? "border-success/40 text-success" : "border-destructive/40 text-destructive"}>
                                        Subscription {subStatus[a.id].state ?? (subStatus[a.id].ok ? "Enabled" : "Unavailable")}
                                      </Badge>
                                      {subStatus[a.id].displayName && (
                                        <span className="text-[10px] text-muted-foreground">{subStatus[a.id].displayName}</span>
                                      )}
                                      <span className="text-[10px] text-muted-foreground">
                                        checked {new Date(subStatus[a.id].checkedAt).toLocaleTimeString()}
                                      </span>
                                    </div>
                                    <p className="break-all font-mono text-[10px] text-muted-foreground">
                                      {subStatus[a.id].subscriptionId}
                                    </p>
                                    {!subStatus[a.id].ok && (
                                      <>
                                        <p className="text-destructive break-words">
                                          {subStatus[a.id].code ? `${subStatus[a.id].code}: ` : ""}{subStatus[a.id].message}
                                        </p>
                                        {subStatus[a.id].suggestion && (
                                          <p className="text-muted-foreground">{subStatus[a.id].suggestion}</p>
                                        )}
                                      </>
                                    )}
                                  </div>
                                )}

                                {dryRuns[a.id] && (
                                  <div className={`rounded-md border p-2 text-[11px] space-y-1 ${
                                    dryRuns[a.id].ok ? "border-success/30 bg-success/5" : "border-destructive/30 bg-destructive/5"
                                  }`}>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <Badge variant="outline" className={dryRuns[a.id].ok ? "border-success/40 text-success" : "border-destructive/40 text-destructive"}>
                                        Dry run {dryRuns[a.id].ok ? "passed" : "blocked"}
                                      </Badge>
                                      <span className="text-[10px] text-muted-foreground">
                                        {dryRuns[a.id].region} · {new Date(dryRuns[a.id].finishedAt).toLocaleTimeString()}
                                      </span>
                                    </div>
                                    <p className="text-muted-foreground break-words">{dryRuns[a.id].summary}</p>
                                    {dryRuns[a.id].subnet && (
                                      <p className="break-all font-mono text-[10px] text-muted-foreground">
                                        {dryRuns[a.id].subnet!.source}: {dryRuns[a.id].subnet!.subnetId}
                                      </p>
                                    )}
                                    {dryRuns[a.id].blockers.map((b) => (
                                      <p key={b.field} className="text-destructive break-words">
                                        {b.message} — {b.suggestion}
                                      </p>
                                    ))}
                                    {dryRuns[a.id].warnings.map((w) => (
                                      <p key={w} className="text-muted-foreground break-words">⚠ {w}</p>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                            <div className="flex flex-wrap gap-2 pt-1">
                              <Button size="sm" variant="outline" className="gap-1" disabled={testingId === a.id} onClick={() => test(a.id)}>
                                {testingId === a.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlugZap className="h-3.5 w-3.5" />}
                                Test
                              </Button>
                              {a.provider === "azure" && (
                                <>
                                  <Button size="sm" variant="outline" className="gap-1" disabled={subBusyId === a.id}
                                    onClick={() => checkSubscription(a.id)}>
                                    {subBusyId === a.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldAlert className="h-3.5 w-3.5" />}
                                    Check subscription
                                  </Button>
                                  <Button size="sm" variant="outline" className="gap-1" disabled={dryRunBusyId === a.id}
                                    onClick={() => runDryRun(a.id)}>
                                    {dryRunBusyId === a.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlugZap className="h-3.5 w-3.5" />}
                                    Dry-run provisioning
                                  </Button>
                                  <Button size="sm" variant="outline" className="gap-1" disabled={credBusyId === a.id}
                                    onClick={() => validateCreds(a.id)}>
                                    {credBusyId === a.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                                    Validate credentials
                                  </Button>
                                  <Button size="sm" variant="outline" className="gap-1" disabled={credBusyId === a.id}
                                    onClick={() => rotateCreds(a.id)}>
                                    <KeyRound className="h-3.5 w-3.5" /> Rotate password
                                  </Button>
                                </>
                              )}

                              <Button size="sm" variant="outline" className="gap-1" onClick={() => openEdit(a)}>
                                <Pencil className="h-3.5 w-3.5" /> Edit
                              </Button>
                              <Button size="sm" variant="ghost" className="gap-1 text-destructive" onClick={() => openDeleteDialog(a)}>
                                <Trash2 className="h-3.5 w-3.5" /> Delete
                              </Button>
                            </div>
                          </CardContent>
                        </Card>
                      </motion.div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{form.id ? "Edit provider account" : "Add provider account"}</DialogTitle>
            <DialogDescription>
              Credentials are stored server-side and are never returned to the browser.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Cloud provider</Label>
                <Select
                  value={form.provider}
                  onValueChange={(v) => setForm({ ...form, provider: v as CloudProvider, config: {}, credentials: {} })}
                  disabled={Boolean(form.id)}
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(Object.keys(PROVIDER_META) as CloudProvider[]).map((p) => (
                      <SelectItem key={p} value={p}>{PROVIDER_META[p].label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Default region <span className="text-muted-foreground font-normal">(optional)</span></Label>
                <Input
                  value={form.default_region}
                  onChange={(e) => setForm({ ...form, default_region: e.target.value })}
                  placeholder={form.provider === "azure" ? "eastus" : "us-east-1"}
                />
                 <p className="text-[11px] text-muted-foreground">
                   Optional — leave blank to use whichever region is available (AWS falls back to <span className="font-mono">us-east-1</span>, Azure to <span className="font-mono">eastus</span>, or the template's own region). Use the provider's region code only (e.g. <span className="font-mono">eastus</span>), no display names or slashes.
                 </p>
                 {formErrors.default_region && <p className="text-[11px] text-destructive">{formErrors.default_region}</p>}


              </div>
            </div>

            <div className="space-y-2">
              <Label>Display name</Label>
              <Input
                value={form.display_name}
                onChange={(e) => setForm({ ...form, display_name: e.target.value })}
                placeholder="Azure — Training Subscription"
              />
            </div>

            <div className="space-y-2">
              <Label>Description</Label>
              <Textarea
                rows={2}
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="What this account is used for"
              />
            </div>

            {providerConfig.length > 0 && (
              <div className="space-y-3 rounded-lg border border-border p-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Configuration</p>

                {form.provider === "azure" && (
                  <>
                    <div className="space-y-1.5">
                      <Label className="text-xs">VM access mode</Label>
                      <Select
                        value={form.config.vm_auth_mode || "password"}
                        onValueChange={(v) => setForm({ ...form, config: { ...form.config, vm_auth_mode: v } })}
                      >
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="password">Stored VM admin password</SelectItem>
                          <SelectItem value="key_vault">Key Vault secret</SelectItem>
                          <SelectItem value="managed_identity">Managed identity (no stored password)</SelectItem>
                        </SelectContent>
                      </Select>
                      <p className="text-[11px] text-muted-foreground">
                        Managed identity attaches an identity to each lab VM and uses an ephemeral bootstrap
                        credential that is never stored. Key Vault reads the password at provision time.
                      </p>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label className="text-xs">Subnet <span className="text-muted-foreground">(optional)</span></Label>

                        <Button size="sm" variant="outline" className="h-7 gap-1 text-[11px]" onClick={loadSubnets} disabled={loadingSubnets}>
                          {loadingSubnets ? <Loader2 className="h-3 w-3 animate-spin" /> : <PlugZap className="h-3 w-3" />}
                          Load subnets
                        </Button>
                      </div>
                      {subnets.length > 0 ? (
                        <Select
                          value={form.config.subnet_id ?? ""}
                          onValueChange={(v) => setForm({ ...form, config: { ...form.config, subnet_id: v } })}
                        >
                          <SelectTrigger><SelectValue placeholder="Select a VNet / subnet" /></SelectTrigger>
                          <SelectContent>
                            {subnets.map((sn) => (
                              <SelectItem key={sn.id} value={sn.id}>{sn.label}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : null}
                      <Input
                        value={form.config.subnet_id ?? ""}
                        placeholder="/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.Network/virtualNetworks/<vnet>/subnets/<subnet>"
                        onChange={(e) => setForm({ ...form, config: { ...form.config, subnet_id: e.target.value } })}
                      />
                      <p className="text-[11px] text-muted-foreground">
                        Optional. Leave blank and provisioning will reuse an existing virtual network subnet in
                        this subscription, or create the lab network from the defaults in Admin → Settings →
                        Network. The resolved subnet is saved back here automatically.
                      </p>

                      <div className="rounded-lg border border-border bg-muted/30 p-2.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-medium">
                            {form.config.subnet_id?.trim()
                              ? "Using the subnet configured above"
                              : "Subnet will be auto-resolved at launch"}
                          </span>
                          <Button
                            size="sm" variant="outline" className="h-7 gap-1 text-[11px]"
                            onClick={checkSubnetReadiness} disabled={checkingSubnet}
                          >
                            {checkingSubnet ? <Loader2 className="h-3 w-3 animate-spin" /> : <ShieldCheck className="h-3 w-3" />}
                            Check permissions
                          </Button>
                        </div>
                        {subnetReadiness ? (
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="outline" className={subnetReadiness.ok ? "border-success/40 text-success" : "border-destructive/40 text-destructive"}>
                                {subnetReadiness.ok ? "Ready" : "Action needed"}
                              </Badge>
                              <Badge variant="outline" className="text-[10px]">
                                {subnetReadiness.plan === "configured"
                                  ? "configured subnet"
                                  : subnetReadiness.plan === "discovered"
                                  ? "will reuse existing subnet"
                                  : "will create lab network"}
                              </Badge>
                              <span className="text-[10px] text-muted-foreground">
                                {subnetReadiness.vnetCount} VNet{subnetReadiness.vnetCount === 1 ? "" : "s"} visible ·
                                checked {new Date(subnetReadiness.checkedAt).toLocaleTimeString()}
                              </span>
                            </div>
                            <p className="text-[10px] text-muted-foreground">
                              permissions — read {subnetReadiness.permissions.read ? "✓" : "✗"} · create{" "}
                              {subnetReadiness.permissions.write ? "✓" : "✗"} · join{" "}
                              {subnetReadiness.permissions.join ? "✓" : "✗"} · resource group{" "}
                              {subnetReadiness.permissions.resourceGroupWrite ? "✓" : "✗"}
                            </p>
                            {subnetReadiness.discoveredSubnetId && !form.config.subnet_id?.trim() && (
                              <p className="break-all font-mono text-[10px] text-muted-foreground">
                                candidate: {subnetReadiness.discoveredSubnetId}
                              </p>
                            )}
                            {subnetReadiness.issues.map((issue, i) => (
                              <p key={i} className="text-[10px] text-destructive">
                                {issue.message} <span className="text-muted-foreground">{issue.suggestion}</span>
                              </p>
                            ))}
                          </div>
                        ) : (
                          <p className="text-[10px] text-muted-foreground">
                            Run the check to verify the service principal can list, create and join subnets.
                          </p>
                        )}
                      </div>

                      {formErrors.subnet_id && <p className="text-[11px] text-destructive">{formErrors.subnet_id}</p>}


                    </div>
                  </>
                )}

                {form.provider === "aws" && (
                  <div className="space-y-3 rounded-lg border border-border/70 bg-muted/20 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <p className="text-xs font-semibold">Network for Guacamole access</p>
                        <p className="text-[11px] text-muted-foreground">
                          Leave blank to let provisioning pick a public subnet and lab security group automatically.
                        </p>
                      </div>
                      <div className="flex gap-1">
                        <Button size="sm" variant="outline" className="h-7 gap-1 text-[11px]" onClick={() => loadAwsNetwork()} disabled={loadingAwsNet}>
                          {loadingAwsNet ? <Loader2 className="h-3 w-3 animate-spin" /> : <PlugZap className="h-3 w-3" />}
                          Load network
                        </Button>
                        <Button size="sm" variant="outline" className="h-7 text-[11px]" onClick={autoSelectAwsNetwork} disabled={loadingAwsNet}>
                          Auto-select
                        </Button>
                      </div>
                    </div>

                    {awsNet && (
                      <>
                        <div className="space-y-1.5">
                          <Label className="text-xs">VPC ({awsNet.region})</Label>
                          <Select
                            value={form.config.vpc_id ?? ""}
                            onValueChange={(v) => {
                              setForm({ ...form, config: { ...form.config, vpc_id: v, subnet_id: "", security_group_id: "" } });
                              loadAwsNetwork(v);
                            }}
                          >
                            <SelectTrigger><SelectValue placeholder="Automatic (default VPC)" /></SelectTrigger>
                            <SelectContent>
                              {awsNet.vpcs.map((v) => (
                                <SelectItem key={v.vpc_id} value={v.vpc_id}>
                                  {v.name ? `${v.name} — ` : ""}{v.vpc_id} · {v.cidr}{v.is_default ? " (default)" : ""}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>

                        <div className="space-y-1.5">
                          <Label className="text-xs">Subnet</Label>
                          <Select
                            value={form.config.subnet_id ?? ""}
                            onValueChange={(v) => setForm({ ...form, config: { ...form.config, subnet_id: v } })}
                          >
                            <SelectTrigger><SelectValue placeholder="Automatic (first public subnet)" /></SelectTrigger>
                            <SelectContent>
                              {awsNet.subnets.map((s) => (
                                <SelectItem key={s.subnet_id} value={s.subnet_id}>
                                  {s.subnet_id} · {s.cidr} · {s.availability_zone} · {s.available_ips} IPs
                                  {s.map_public_ip ? " · public" : " · private"}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>

                        <div className="space-y-1.5">
                          <Label className="text-xs">Security group</Label>
                          <Select
                            value={form.config.security_group_id ?? ""}
                            onValueChange={(v) => setForm({ ...form, config: { ...form.config, security_group_id: v } })}
                          >
                            <SelectTrigger><SelectValue placeholder="Automatic (create skilllabs-lab-sg)" /></SelectTrigger>
                            <SelectContent>
                              {awsNet.security_groups.map((g) => (
                                <SelectItem key={g.group_id} value={g.group_id}>
                                  {g.group_name} · {g.group_id}
                                  {g.allows_rdp ? " · RDP" : ""}{g.allows_ssh ? " · SSH" : ""}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>

                        {awsNet.guidance.length > 0 && (
                          <ul className="space-y-1 rounded-md border border-warning/30 bg-warning/5 p-2 text-[11px] text-warning">
                            {awsNet.guidance.map((g) => <li key={g}>• {g}</li>)}
                          </ul>
                        )}
                      </>
                    )}
                  </div>
                )}


                {providerConfig.map((f) => (
                  <div key={f.key} className="space-y-1.5">
                    <Label className="text-xs">{f.label}</Label>
                    <Input
                      value={form.config[f.key] ?? ""}
                      placeholder={f.placeholder}
                      onChange={(e) => setForm({ ...form, config: { ...form.config, [f.key]: e.target.value } })}
                    />
                    {formErrors[f.key] && <p className="text-[11px] text-destructive">{formErrors[f.key]}</p>}
                  </div>
                ))}
              </div>
            )}

            {providerCreds.length > 0 ? (
              <div className="space-y-3 rounded-lg border border-border p-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Credentials {form.id && <span className="normal-case font-normal">— leave blank to keep existing</span>}
                </p>
                {providerCreds.map((f) => (
                  <div key={f.key} className="space-y-1.5">
                    <Label className="text-xs">{f.label}</Label>
                    <Input
                      type={f.key.includes("secret") || f.key.includes("token") || f.key.includes("password") ? "password" : "text"}
                      autoComplete="new-password"
                      value={form.credentials[f.key] ?? ""}
                      onChange={(e) => setForm({ ...form, credentials: { ...form.credentials, [f.key]: e.target.value } })}
                    />
                    {formErrors[f.key] && <p className="text-[11px] text-destructive">{formErrors[f.key]}</p>}
                  </div>
                ))}
              </div>
            ) : (
              <p className="rounded-md border border-warning/30 bg-warning/5 p-3 text-xs text-warning">
                Session issuing for this provider is not implemented yet — you can still register the account for planning.
              </p>
            )}

            <div className="flex items-center justify-between rounded-lg border border-border p-3">
              <div>
                <p className="text-sm font-medium">Default for this provider</p>
                <p className="text-xs text-muted-foreground">Used by templates with no explicit account.</p>
              </div>
              <Switch checked={form.is_default} onCheckedChange={(v) => setForm({ ...form, is_default: v })} />
            </div>

            <div className="flex items-center justify-between rounded-lg border border-border p-3">
              <div>
                <p className="text-sm font-medium">Active</p>
                <p className="text-xs text-muted-foreground">Disabled accounts cannot issue new sessions.</p>
              </div>
              <Switch
                checked={form.status === "active"}
                onCheckedChange={(v) => setForm({ ...form, status: v ? "active" : "disabled" })}
              />
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>Cancel</Button>
            <Button onClick={save} disabled={saving} className="gap-2">
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              {form.id ? "Save changes" : "Add provider"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(o) => { if (!o) { setDeleteTarget(null); setDeps(null); } }}
      >
        <AlertDialogContent className="max-w-2xl">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleteTarget?.display_name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Stored credentials for this account will be permanently removed. Anything still linked to it is listed below.
            </AlertDialogDescription>
          </AlertDialogHeader>

          <div className="max-h-[50vh] space-y-4 overflow-y-auto text-sm">
            {depsLoading && (
              <p className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Checking dependencies…
              </p>
            )}

            {!depsLoading && deps && (
              <>
                <div className="flex flex-wrap gap-2">
                  <Badge variant={deps.counts.lab_templates ? "destructive" : "secondary"}>
                    {deps.counts.lab_templates} lab template(s)
                  </Badge>
                  <Badge variant={deps.counts.access_templates ? "destructive" : "secondary"}>
                    {deps.counts.access_templates} access template(s)
                  </Badge>
                  <Badge variant={deps.counts.active_vms ? "destructive" : "secondary"}>
                    {deps.counts.active_vms} active VM(s)
                  </Badge>
                  <Badge variant={deps.counts.active_sessions ? "destructive" : "secondary"}>
                    {deps.counts.active_sessions} live session(s)
                  </Badge>
                </div>
                <p className="text-muted-foreground">{deps.summary}</p>

                {(deps.lab_templates.length > 0 || deps.access_templates.length > 0) && (
                  <div className="rounded-md border border-border p-3 space-y-2">
                    <p className="font-medium">Linked templates</p>
                    <ul className="space-y-1 text-muted-foreground">
                      {deps.lab_templates.map((t) => (
                        <li key={t.id} className="flex justify-between gap-2">
                          <span>Lab · {t.name}</span>
                          <span className="text-xs">{t.status ?? "—"}</span>
                        </li>
                      ))}
                      {deps.access_templates.map((t) => (
                        <li key={t.id} className="flex justify-between gap-2">
                          <span>Access · {t.name}</span>
                          <span className="text-xs">{t.status ?? "—"}</span>
                        </li>
                      ))}
                    </ul>

                    <div className="flex flex-wrap items-center gap-2 pt-2">
                      <Select value={reassignTo} onValueChange={setReassignTo}>
                        <SelectTrigger className="w-64"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__detach__">Detach (no provider account)</SelectItem>
                          {accounts
                            .filter((a) => a.id !== deleteTarget?.id && a.provider === deleteTarget?.provider)
                            .map((a) => (
                              <SelectItem key={a.id} value={a.id}>Reassign to {a.display_name}</SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                      <Button size="sm" variant="outline" className="gap-2" onClick={reassignTemplates} disabled={reassignBusy}>
                        {reassignBusy && <Loader2 className="h-4 w-4 animate-spin" />}
                        Apply to all templates
                      </Button>
                    </div>
                  </div>
                )}

                {deps.active_vms.length > 0 && (
                  <div className="rounded-md border border-border p-3 space-y-1">
                    <p className="font-medium">Active VMs</p>
                    {deps.active_vms.map((v) => (
                      <div key={v.id} className="flex justify-between gap-2 text-muted-foreground">
                        <span className="font-mono text-xs">{v.id.slice(0, 8)}…</span>
                        <span className="text-xs">{v.status} · {v.region ?? "—"}</span>
                      </div>
                    ))}
                    <p className="pt-1 text-xs text-muted-foreground">Terminate these VMs before deleting the account.</p>
                  </div>
                )}

                {deps.active_sessions.length > 0 && (
                  <div className="rounded-md border border-border p-3 space-y-1">
                    <p className="font-medium">Live sessions</p>
                    {deps.active_sessions.map((s) => (
                      <div key={s.id} className="flex justify-between gap-2 text-muted-foreground">
                        <span className="font-mono text-xs">{s.id.slice(0, 8)}…</span>
                        <span className="text-xs">{s.status} · started {new Date(s.started_at).toLocaleString()}</span>
                      </div>
                    ))}
                  </div>
                )}

                <Button
                  size="sm" variant="ghost"
                  onClick={() => deleteTarget && refreshDeps(deleteTarget.id)}
                  disabled={depsLoading}
                >
                  Re-check dependencies
                </Button>
              </>
            )}
          </div>

          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); remove(); }}
              disabled={deleting || depsLoading || Boolean(deps?.blocking)}
              className="bg-destructive text-destructive-foreground"
            >
              {deleting ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

    </DashboardLayout>
  );
}
