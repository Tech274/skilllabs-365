import { DashboardLayout } from "@/components/DashboardLayout";
import { errorMessage } from "@/lib/edge-error";
import { motion } from "framer-motion";
import { Plus, Pencil, Trash2, Monitor, Terminal, Copy, MoreVertical, Play, Loader2, UserPlus, X, Sparkles, Image as ImageIcon, RefreshCw, Search, Lock, AlertTriangle, Link2 } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useState, useEffect } from "react";
import { cn } from "@/lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { toast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import { readFunctionError } from "@/lib/function-error";
import type { Tables, TablesInsert } from "@/integrations/supabase/types";
import { idempotencyHeaders, resetIdempotency } from "@/lib/idempotency";
import { VmBindingDialog, type VmBindingLab } from "@/components/VmBindingDialog";
import { LabWorkbenchManager } from "@/components/LabWorkbenchManager";

type LabTemplate = Tables<"lab_templates">;

type CloudProvider = "azure" | "aws";

interface LabForm {
  provider: CloudProvider;
  name: string;
  description: string;
  protocol: string;
  vm_size: string;
  os_image: string;
  duration: number;
  idle_timeout: number;
  clipboard_enabled: boolean;
  file_transfer_enabled: boolean;
  region: string;
  status: string;
  provider_account_id: string;
  gallery_image_id: string;
  gallery_image_label: string;
}

interface GalleryImageOption {
  id: string;
  label: string;
  galleryName: string;
  imageName: string;
  osType: string;
  osState: string | null;
  publisher: string | null;
  offer: string | null;
  sku: string | null;
  description: string | null;
  version: string | null;
  publishedDate: string | null;
  versionCount: number;
  location: string;
}

const emptyForm: LabForm = {
  provider: 'azure', name: '', description: '', protocol: 'RDP', vm_size: 'Standard_B2s', os_image: 'Windows Server 2022',
  duration: 120, idle_timeout: 20, clipboard_enabled: true, file_transfer_enabled: false, region: 'All Regions', status: 'draft', provider_account_id: '',
  gallery_image_id: '', gallery_image_label: '',
};

const ALL = "__all__";

/** Per-provider option sets — sizes, regions and default images differ between clouds. */
const VM_SIZES: Record<CloudProvider, { value: string; label: string }[]> = {
  azure: [
    { value: 'Standard_B2s', label: 'B2s (2 vCPU, 4 GB)' },
    { value: 'Standard_B2ms', label: 'B2ms (2 vCPU, 8 GB)' },
    { value: 'Standard_B4ms', label: 'B4ms (4 vCPU, 16 GB)' },
    { value: 'Standard_D2s_v3', label: 'D2s v3 (2 vCPU, 8 GB)' },
  ],
  aws: [
    { value: 't3.medium', label: 't3.medium (2 vCPU, 4 GB)' },
    { value: 't3.large', label: 't3.large (2 vCPU, 8 GB)' },
    { value: 't3.xlarge', label: 't3.xlarge (4 vCPU, 16 GB)' },
    { value: 'm5.large', label: 'm5.large (2 vCPU, 8 GB)' },
    { value: 'm5.xlarge', label: 'm5.xlarge (4 vCPU, 16 GB)' },
  ],
};

const REGIONS: Record<CloudProvider, { value: string; label: string }[]> = {
  azure: [
    { value: 'All Regions', label: 'All Regions' },
    { value: 'East US', label: 'East US' },
    { value: 'Central India', label: 'Central India' },
  ],
  aws: [
    { value: 'us-east-1', label: 'US East (N. Virginia) — us-east-1' },
    { value: 'us-west-2', label: 'US West (Oregon) — us-west-2' },
    { value: 'ap-south-1', label: 'Asia Pacific (Mumbai) — ap-south-1' },
    { value: 'eu-west-1', label: 'Europe (Ireland) — eu-west-1' },
    { value: 'ap-southeast-1', label: 'Asia Pacific (Singapore) — ap-southeast-1' },
  ],
};

const OS_IMAGES: Record<CloudProvider, { value: string; label: string; protocol: string }[]> = {
  azure: [
    { value: 'Windows Server 2022', label: 'Windows Server 2022', protocol: 'RDP' },
    { value: 'Ubuntu 22.04 LTS', label: 'Ubuntu 22.04 LTS', protocol: 'SSH' },
  ],
  aws: [
    { value: 'Windows Server 2022', label: 'Windows Server 2022 (latest AMI)', protocol: 'RDP' },
    { value: 'Ubuntu 22.04 LTS', label: 'Ubuntu 22.04 LTS (latest AMI)', protocol: 'SSH' },
    { value: 'Amazon Linux 2023', label: 'Amazon Linux 2023 (latest AMI)', protocol: 'SSH' },
  ],
};

/** Reset provider-specific fields when the cloud changes so we never save an Azure size on AWS. */
const providerDefaults = (provider: CloudProvider): Partial<LabForm> => ({
  provider,
  vm_size: VM_SIZES[provider][0].value,
  region: REGIONS[provider][0].value,
  os_image: OS_IMAGES[provider][0].value,
  protocol: OS_IMAGES[provider][0].protocol,
  provider_account_id: '',
  gallery_image_id: '',
  gallery_image_label: '',
});
const GALLERY_CACHE_TTL_MS = 10 * 60 * 1000;
/** Gallery listings are slow ARM calls — cache per provider account for the session. */
const galleryCache = new Map<string, { images: GalleryImageOption[]; at: number }>();

const statusStyle: Record<string, string> = {
  published: 'bg-success/10 text-success',
  draft: 'bg-warning/10 text-warning',
  archived: 'bg-muted text-muted-foreground',
};

interface ProviderAccount {
  id: string;
  provider: string;
  display_name: string;
  status: string;
  is_default: boolean;
  default_region: string | null;
  readiness?: { ready: boolean; missing: { field: string; label: string }[] } | null;
}

interface InstructorProfile {
  user_id: string;
  display_name: string;
  email: string | null;
}

export default function LabManagement() {
  const navigate = useNavigate();
  const [labs, setLabs] = useState<LabTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingLab, setEditingLab] = useState<LabTemplate | null>(null);
  const [form, setForm] = useState<LabForm>(emptyForm);
  const [launchingId, setLaunchingId] = useState<string | null>(null);

  // Assignment state
  const [assignDialogOpen, setAssignDialogOpen] = useState(false);
  const [assigningLab, setAssigningLab] = useState<LabTemplate | null>(null);
  const [instructors, setInstructors] = useState<InstructorProfile[]>([]);
  const [assignedInstructorIds, setAssignedInstructorIds] = useState<string[]>([]);
  const [students, setStudents] = useState<InstructorProfile[]>([]);
  const [assignedStudentIds, setAssignedStudentIds] = useState<string[]>([]);
  const [assignLoading, setAssignLoading] = useState(false);

  // Delete confirmation state
  // Provider binding (VM template binding readiness)
  const [bindingLab, setBindingLab] = useState<VmBindingLab | null>(null);
  const [bindingOpen, setBindingOpen] = useState(false);

  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deletingLab, setDeletingLab] = useState<LabTemplate | null>(null);
  const [genLoading, setGenLoading] = useState(false);

  // Every template must point at a Resource Provider account — provisioning is blocked otherwise.
  const [providerAccounts, setProviderAccounts] = useState<ProviderAccount[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(true);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [seedingAws, setSeedingAws] = useState(false);

  // Compute Image Gallery images available on the selected Azure account.
  const [galleryImages, setGalleryImages] = useState<GalleryImageOption[]>([]);
  const [galleryLoading, setGalleryLoading] = useState(false);
  const [galleryError, setGalleryError] = useState<string | null>(null);
  const [galleryFetchedAt, setGalleryFetchedAt] = useState<number | null>(null);
  const [gallerySearch, setGallerySearch] = useState("");
  const [galleryFilters, setGalleryFilters] = useState({ publisher: ALL, offer: ALL, sku: ALL, version: ALL });
  /**
   * Pinned image definition snapshot. Once an image version is chosen it stays fixed for the
   * whole edit — refreshing the gallery never rewrites the selection, it only tells us whether
   * the pinned version still exists upstream.
   */
  const [pinnedImage, setPinnedImage] = useState<GalleryImageOption | null>(null);

  const loadGalleryImages = async (accountId: string, force = false) => {
    if (!accountId) {
      setGalleryImages([]); setGalleryError(null); setGalleryFetchedAt(null);
      return;
    }
    const cached = galleryCache.get(accountId);
    if (!force && cached && Date.now() - cached.at < GALLERY_CACHE_TTL_MS) {
      setGalleryImages(cached.images);
      setGalleryFetchedAt(cached.at);
      setGalleryError(null);
      return;
    }
    setGalleryLoading(true);
    setGalleryError(null);
    try {
      const { data, error } = await supabase.functions.invoke("cloud-provider-accounts", {
        body: { action: "list_gallery_images", id: accountId },
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generated PostgREST/Json types don't model this shape; value is validated at use site
      if (error || (data as any)?.error) throw new Error(await readFunctionError(error, data));
      const options: GalleryImageOption[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generated PostgREST/Json types don't model this shape; value is validated at use site
      for (const gallery of ((data as any)?.galleries ?? []) as any[]) {
        for (const img of gallery.images ?? []) {
          if (!img.latestVersionId) continue;
          options.push({
            id: img.latestVersionId,
            label: `${gallery.name} / ${img.name}`,
            galleryName: gallery.name,
            imageName: img.name,
            osType: img.osType,
            osState: img.osState ?? null,
            publisher: img.publisher ?? null,
            offer: img.offer ?? null,
            sku: img.sku ?? null,
            description: img.description ?? null,
            version: img.latestVersion,
            publishedDate: img.latestVersionPublishedDate ?? null,
            versionCount: (img.versions ?? []).length,
            location: gallery.location,
          });
        }
      }
      const at = Date.now();
      galleryCache.set(accountId, { images: options, at });
      setGalleryImages(options);
      // Keep the pinned snapshot's metadata fresh, but never change which version is selected.
      setPinnedImage(prev => {
        if (!prev) return prev;
        const same = options.find(o => o.id === prev.id);
        return same ? { ...same } : prev;
      });
      setGalleryFetchedAt(at);
      if (force) {
        toast({ title: "Gallery refreshed", description: `${options.length} image definition${options.length === 1 ? "" : "s"} loaded from Azure.` });
      }
    } catch (err) {
      const message = errorMessage(err) || "Failed to load gallery images";
      // Keep any cached results visible so the editor stays usable after a failed refresh.
      if (cached) {
        setGalleryImages(cached.images);
        setGalleryFetchedAt(cached.at);
      } else {
        setGalleryImages([]);
        setGalleryFetchedAt(null);
      }
      setGalleryError(message);
      toast({ title: "Gallery refresh failed", description: message, variant: "destructive" });
    } finally {
      setGalleryLoading(false);
    }
  };


  const fetchProviderAccounts = async () => {
    setAccountsLoading(true);
    setAccountsError(null);
    try {
      const { data, error } = await supabase.functions.invoke("cloud-provider-accounts", { body: { action: "list" } });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generated PostgREST/Json types don't model this shape; value is validated at use site
      if (error || (data as any)?.error) throw new Error(await readFunctionError(error, data));
      // Keep every account (including disabled / incomplete ones) so the picker can explain gaps.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generated PostgREST/Json types don't model this shape; value is validated at use site
      setProviderAccounts(((data as any)?.accounts ?? []).filter(
        (a: ProviderAccount) => a.provider === "azure" || a.provider === "aws",
      ));
    } catch (err) {
      setProviderAccounts([]);
      setAccountsError(errorMessage(err) || "Failed to load resource provider accounts");
    } finally {
      setAccountsLoading(false);
    }
  };

  // Only active accounts for the selected cloud can back this template.
  const providerScoped = providerAccounts.filter(a => a.provider === form.provider);
  const accountsForProvider = providerScoped.filter(a => a.status === "active" && a.readiness?.ready !== false);

  /** Explain precisely why the account picker has nothing to offer for the selected cloud. */
  const providerUnavailableReason = (): { title: string; detail: string; fixes: string[] } | null => {
    if (accountsLoading || accountsForProvider.length > 0) return null;
    const cloud = form.provider === "aws" ? "AWS" : "Azure";
    if (accountsError) {
      return {
        title: `Couldn't load ${cloud} accounts`,
        detail: accountsError,
        fixes: ["Only admins can list resource providers — sign in with an admin account.", "Retry the load with the refresh action below."],
      };
    }
    if (providerScoped.length === 0) {
      return {
        title: `No ${cloud} accounts registered`,
        detail: `There is no ${cloud} resource provider account on this platform yet, so no template can target ${cloud}.`,
        fixes: [`Go to Admin → Resource Providers and add a ${cloud} account.`,
                form.provider === "aws"
                  ? "AWS needs an Access Key ID, Secret Access Key and a default Role ARN. The default region is optional."
                  : "Azure needs tenant/client/subscription IDs plus a subnet."],
      };
    }
    const disabled = providerScoped.filter(a => a.status !== "active");
    const incomplete = providerScoped.filter(a => a.status === "active" && a.readiness?.ready === false);
    if (incomplete.length > 0) {
      const missing = Array.from(new Set(incomplete.flatMap(a => (a.readiness?.missing ?? []).map(m => m.label))));
      const regionGap = missing.some(m => /region/i.test(m));
      return {
        title: `${cloud} account is not ready`,
        detail: `${incomplete.map(a => a.display_name).join(", ")} ${incomplete.length === 1 ? "is" : "are"} missing required configuration: ${missing.join(", ") || "unknown fields"}.`,
        fixes: [
          "Open Admin → Resource Providers and complete the highlighted fields.",
          regionGap ? "Optionally set a default region (for example us-east-1); otherwise the template region or an available default is used." : "Run “Test connection” to confirm the credentials have the required permissions.",
        ],
      };
    }
    if (disabled.length > 0) {
      return {
        title: `${cloud} accounts are disabled`,
        detail: `${disabled.map(a => a.display_name).join(", ")} ${disabled.length === 1 ? "is" : "are"} marked disabled, so ${cloud} cannot be selected.`,
        fixes: ["Re-enable the account under Admin → Resource Providers."],
      };
    }
    return {
      title: `No eligible ${cloud} accounts`,
      detail: `No ${cloud} account is currently usable for provisioning.`,
      fixes: ["Check Admin → Resource Providers for credential or permission errors."],
    };
  };

  const fetchLabs = async () => {
    const { data, error } = await supabase.from("lab_templates").select("*").order("created_at", { ascending: false });
    if (error) {
      toast({ title: "Error", description: "Failed to load lab templates.", variant: "destructive" });
    } else {
      setLabs(data || []);
    }
    setLoading(false);
  };

  useEffect(() => { fetchLabs(); fetchProviderAccounts(); }, []);

  const openCreate = () => {
    setEditingLab(null); setForm(emptyForm); setGalleryImages([]); setGalleryError(null); setGalleryFetchedAt(null); setPinnedImage(null);
    setGallerySearch(""); setGalleryFilters({ publisher: ALL, offer: ALL, sku: ALL, version: ALL });
    setDialogOpen(true);
  };

  const openEdit = (lab: LabTemplate) => {
    setEditingLab(lab);
    const anyLab = lab as LabTemplate & { gallery_image_id?: string | null; gallery_image_label?: string | null };
    setForm({
      provider: (lab.provider === "aws" ? "aws" : "azure") as CloudProvider,
      name: lab.name, description: lab.description || '', protocol: lab.protocol,
      vm_size: lab.vm_size, os_image: lab.os_image, duration: lab.duration,
      idle_timeout: lab.idle_timeout, clipboard_enabled: lab.clipboard_enabled,
      file_transfer_enabled: lab.file_transfer_enabled, region: lab.region, status: lab.status,
      provider_account_id: lab.provider_account_id ?? '',
      gallery_image_id: anyLab.gallery_image_id ?? '',
      gallery_image_label: anyLab.gallery_image_label ?? '',
    });
    setPinnedImage(null);
    if (lab.provider !== "aws" && lab.provider_account_id) loadGalleryImages(lab.provider_account_id);
    setDialogOpen(true);
  };

  const handleSave = async () => {
    if (!form.name.trim()) return;
    if (!form.provider_account_id) {
      toast({
        title: "Resource provider required",
        description: `Pick the ${form.provider === "aws" ? "AWS" : "Azure"} account this lab provisions into (Admin → Resource Providers).`,
        variant: "destructive",
      });
      return;
    }
    const payload = { ...form };
    if (editingLab) {
      const { error } = await supabase.from("lab_templates").update(payload).eq("id", editingLab.id);
      if (error) { toast({ title: "Error", description: error.message, variant: "destructive" }); return; }
      toast({ title: "Lab updated", description: `${form.name} has been updated.` });
    } else {
      const insert: TablesInsert<"lab_templates"> = { ...payload };
      const { error } = await supabase.from("lab_templates").insert(insert);
      if (error) { toast({ title: "Error", description: error.message, variant: "destructive" }); return; }
      toast({ title: "Lab created", description: `${form.name} has been created.` });
    }
    setDialogOpen(false);
    fetchLabs();
  };

  /** Starter AWS templates so admins can provision EC2 labs without hand-building a template. */
  const AWS_STARTER_TEMPLATES: Omit<LabForm, 'provider' | 'provider_account_id'>[] = [
    {
      name: 'AWS Linux Terminal Lab (Amazon Linux 2023)',
      description: 'Amazon Linux 2023 EC2 instance with SSH access through the Guacamole gateway.',
      protocol: 'SSH', vm_size: 't3.medium', os_image: 'Amazon Linux 2023',
      duration: 120, idle_timeout: 20, clipboard_enabled: true, file_transfer_enabled: false,
      region: 'us-east-1', status: 'published', gallery_image_id: '', gallery_image_label: '',
    },
    {
      name: 'AWS Ubuntu Developer Lab (22.04 LTS)',
      description: 'Ubuntu 22.04 LTS EC2 instance for developer and DevOps exercises over SSH.',
      protocol: 'SSH', vm_size: 't3.large', os_image: 'Ubuntu 22.04 LTS',
      duration: 180, idle_timeout: 20, clipboard_enabled: true, file_transfer_enabled: true,
      region: 'us-east-1', status: 'published', gallery_image_id: '', gallery_image_label: '',
    },
    {
      name: 'AWS Windows Server 2022 Lab',
      description: 'Windows Server 2022 EC2 instance with full desktop access over RDP.',
      protocol: 'RDP', vm_size: 't3.large', os_image: 'Windows Server 2022',
      duration: 180, idle_timeout: 25, clipboard_enabled: true, file_transfer_enabled: false,
      region: 'us-east-1', status: 'published', gallery_image_id: '', gallery_image_label: '',
    },
  ];

  const seedAwsTemplates = async () => {
    const awsAccounts = providerAccounts.filter(a => a.provider === "aws" && a.status === "active" && a.readiness?.ready !== false);
    const account = awsAccounts.find(a => a.is_default) ?? awsAccounts[0];
    if (!account) {
      toast({
        title: "No eligible AWS account",
        description: "Add a ready AWS account under Admin → Resource Providers before seeding templates.",
        variant: "destructive",
      });
      return;
    }
    setSeedingAws(true);
    try {
      const existing = new Set(labs.map(l => l.name));
      const rows = AWS_STARTER_TEMPLATES
        .filter(t => !existing.has(t.name))
        .map(t => ({
          ...t,
          provider: 'aws',
          provider_account_id: account.id,
          region: account.default_region || t.region,
        })) as TablesInsert<"lab_templates">[];
      if (rows.length === 0) {
        toast({ title: "Already seeded", description: "The default AWS templates already exist." });
        return;
      }
      const { error } = await supabase.from("lab_templates").insert(rows);
      if (error) throw new Error(error.message);
      toast({ title: "AWS templates added", description: `${rows.length} default AWS lab template${rows.length === 1 ? "" : "s"} created on ${account.display_name}.` });
      fetchLabs();
    } catch (err) {
      toast({ title: "Seeding failed", description: errorMessage(err), variant: "destructive" });
    } finally {
      setSeedingAws(false);
    }
  };

  const confirmDelete = (lab: LabTemplate) => {
    setDeletingLab(lab);
    setDeleteDialogOpen(true);
  };

  const handleDelete = async () => {
    if (!deletingLab) return;
    const { error } = await supabase.from("lab_templates").delete().eq("id", deletingLab.id);
    if (error) { toast({ title: "Error", description: error.message, variant: "destructive" }); return; }
    setLabs(prev => prev.filter(l => l.id !== deletingLab.id));
    toast({ title: "Lab deleted", description: `${deletingLab.name} has been removed.` });
    setDeleteDialogOpen(false);
    setDeletingLab(null);
  };

  const handleDuplicate = async (lab: LabTemplate) => {
    const insert: TablesInsert<"lab_templates"> = {
      name: `${lab.name} (Copy)`, description: lab.description, protocol: lab.protocol,
      vm_size: lab.vm_size, os_image: lab.os_image, duration: lab.duration,
      idle_timeout: lab.idle_timeout, clipboard_enabled: lab.clipboard_enabled,
      file_transfer_enabled: lab.file_transfer_enabled, region: lab.region, status: 'draft',
      provider: lab.provider, provider_account_id: lab.provider_account_id,
      gallery_image_id: lab.gallery_image_id, gallery_image_label: lab.gallery_image_label,
    };
    const { error } = await supabase.from("lab_templates").insert(insert);
    if (error) { toast({ title: "Error", description: error.message, variant: "destructive" }); return; }
    toast({ title: "Lab duplicated", description: `${lab.name} (Copy) created as draft.` });
    fetchLabs();
  };

  const handleLaunchLab = async (lab: LabTemplate) => {
    setLaunchingId(lab.id);
    try {
      const { data, error } = await supabase.functions.invoke("provision-lab", {
        body: { lab_template_id: lab.id },
        headers: idempotencyHeaders(`provision:${lab.id}`),
      });
      if (error || data?.error) throw new Error(await readFunctionError(error, data));
      toast({ title: "VM Ready", description: "Redirecting to your lab session..." });
      navigate(`/labs/session/${lab.id}?vm_id=${data.vm_id}`);
    } catch (err) {
      // Failed attempt: next click should be a fresh provisioning operation.
      resetIdempotency(`provision:${lab.id}`);
      toast({ title: "Launch Failed", description: errorMessage(err) || "Failed to provision VM.", variant: "destructive" });
    } finally {
      setLaunchingId(null);
    }
  };

  const openAssignDialog = async (lab: LabTemplate) => {
    setAssigningLab(lab);
    setAssignLoading(true);
    setAssignDialogOpen(true);
    const [instructorRoleRes, studentRoleRes, assignRes, studentAssignRes] = await Promise.all([
      supabase.from("user_roles").select("user_id").eq("role", "instructor"),
      supabase.from("user_roles").select("user_id").eq("role", "student"),
      supabase.from("lab_assignments").select("instructor_id").eq("lab_template_id", lab.id),
      supabase.from("student_lab_assignments").select("student_id").eq("lab_template_id", lab.id).is("revoked_at", null),
    ]);
    const instructorUserIds = instructorRoleRes.data?.map(r => r.user_id) ?? [];
    const studentUserIds = studentRoleRes.data?.map(r => r.user_id) ?? [];
    setAssignedInstructorIds(assignRes.data?.map(a => a.instructor_id) ?? []);
    setAssignedStudentIds(studentAssignRes.data?.map(a => a.student_id) ?? []);

    const allIds = Array.from(new Set([...instructorUserIds, ...studentUserIds]));
    if (allIds.length > 0) {
      const { data: profiles } = await supabase.from("profiles").select("user_id, display_name, email").in("user_id", allIds);
      const list = profiles ?? [];
      setInstructors(list.filter(p => instructorUserIds.includes(p.user_id)));
      setStudents(list.filter(p => studentUserIds.includes(p.user_id)));
    } else {
      setInstructors([]);
      setStudents([]);
    }
    setAssignLoading(false);
  };

  const handleAssign = async (instructorId: string) => {
    if (!assigningLab) return;
    const { error } = await supabase.from("lab_assignments").insert({ lab_template_id: assigningLab.id, instructor_id: instructorId });
    if (error) { toast({ title: "Error", description: error.message, variant: "destructive" }); return; }
    setAssignedInstructorIds(prev => [...prev, instructorId]);
    toast({ title: "Assigned", description: "Instructor assigned to lab." });
  };

  const handleUnassign = async (instructorId: string) => {
    if (!assigningLab) return;
    const { error } = await supabase.from("lab_assignments").delete().eq("lab_template_id", assigningLab.id).eq("instructor_id", instructorId);
    if (error) { toast({ title: "Error", description: error.message, variant: "destructive" }); return; }
    setAssignedInstructorIds(prev => prev.filter(id => id !== instructorId));
    toast({ title: "Removed", description: "Instructor removed from lab." });
  };

  const handleAssignStudent = async (studentId: string) => {
    if (!assigningLab) return;
    const { data: authData } = await supabase.auth.getUser();
    const { error } = await supabase
      .from("student_lab_assignments")
      .upsert(
        { lab_template_id: assigningLab.id, student_id: studentId, assigned_by: authData.user?.id ?? null, revoked_at: null },
        { onConflict: "lab_template_id,student_id" },
      );
    if (error) { toast({ title: "Error", description: error.message, variant: "destructive" }); return; }
    setAssignedStudentIds(prev => [...prev, studentId]);
    toast({ title: "Assigned", description: "Student can now see and launch this lab." });
  };

  const handleUnassignStudent = async (studentId: string) => {
    if (!assigningLab) return;
    // Soft revoke keeps an auditable history of who removed the assignment and when.
    const { error } = await supabase
      .from("student_lab_assignments")
      .update({ revoked_at: new Date().toISOString() })
      .eq("lab_template_id", assigningLab.id)
      .eq("student_id", studentId)
      .is("revoked_at", null);
    if (error) { toast({ title: "Error", description: error.message, variant: "destructive" }); return; }
    setAssignedStudentIds(prev => prev.filter(id => id !== studentId));
    toast({ title: "Removed", description: "Student removed from this lab." });
  };

  const uniqueValues = (key: "publisher" | "offer" | "sku" | "version") =>
    Array.from(new Set(galleryImages.map(g => g[key]).filter((v): v is string => !!v))).sort();

  const filteredGalleryImages = galleryImages.filter(img => {
    const q = gallerySearch.trim().toLowerCase();
    const haystack = [img.label, img.imageName, img.galleryName, img.publisher, img.offer, img.sku, img.version, img.osType]
      .filter(Boolean).join(" ").toLowerCase();
    if (q && !haystack.includes(q)) return false;
    if (galleryFilters.publisher !== ALL && img.publisher !== galleryFilters.publisher) return false;
    if (galleryFilters.offer !== ALL && img.offer !== galleryFilters.offer) return false;
    if (galleryFilters.sku !== ALL && img.sku !== galleryFilters.sku) return false;
    if (galleryFilters.version !== ALL && img.version !== galleryFilters.version) return false;
    return true;
  });

  const galleryFiltersActive =
    !!gallerySearch.trim() || Object.values(galleryFilters).some(v => v !== ALL);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold text-foreground">Lab Management</h1>
            <p className="text-sm text-muted-foreground mt-1">{labs.length} lab templates configured</p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={seedAwsTemplates} disabled={seedingAws} className="gap-2">
              {seedingAws ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Add default AWS templates
            </Button>
            <Button onClick={openCreate} className="gap-2"><Plus className="h-4 w-4" /> Create Lab Template</Button>
          </div>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-20"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
        ) : labs.length === 0 ? (
          <div className="text-center py-20 text-muted-foreground"><p className="text-sm">No lab templates yet. Create one to get started.</p></div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {labs.map((lab, i) => (
              <motion.div key={lab.id} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}
                className="rounded-xl border border-border bg-card p-5 space-y-4 hover:border-primary/30 transition-colors">
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-2">
                    {lab.protocol.toUpperCase() === 'RDP' ? <Monitor className="h-4 w-4 text-primary" /> : <Terminal className="h-4 w-4 text-success" />}
                    <h3 className="text-sm font-semibold text-foreground">{lab.name}</h3>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className={cn("inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium uppercase", statusStyle[lab.status] || statusStyle.draft)}>{lab.status}</span>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button className="p-1 rounded hover:bg-muted transition-colors"><MoreVertical className="h-3.5 w-3.5 text-muted-foreground" /></button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onClick={() => openEdit(lab)}><Pencil className="h-3.5 w-3.5 mr-2" /> Edit</DropdownMenuItem>
                        <DropdownMenuItem onClick={() => handleDuplicate(lab)}><Copy className="h-3.5 w-3.5 mr-2" /> Duplicate</DropdownMenuItem>
                        <DropdownMenuItem onClick={() => openAssignDialog(lab)}><UserPlus className="h-3.5 w-3.5 mr-2" /> Assign Users</DropdownMenuItem>
                        <DropdownMenuItem onClick={() => {
                          setBindingLab({ id: lab.id, name: lab.name, provider: lab.provider, provider_account_id: lab.provider_account_id });
                          setBindingOpen(true);
                        }}><Link2 className="h-3.5 w-3.5 mr-2" /> Provider Binding</DropdownMenuItem>
                        <DropdownMenuItem onClick={() => confirmDelete(lab)} className="text-destructive focus:text-destructive"><Trash2 className="h-3.5 w-3.5 mr-2" /> Delete</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground line-clamp-2">{lab.description}</p>
                <div className="grid grid-cols-2 gap-2 text-center">
                  <div className="rounded-lg bg-muted/50 p-2">
                    <p className="text-sm font-mono font-semibold text-foreground">{lab.duration}m</p>
                    <p className="text-[9px] text-muted-foreground uppercase">Duration</p>
                  </div>
                  <div className="rounded-lg bg-muted/50 p-2">
                    <p className="text-sm font-mono font-semibold text-foreground">{lab.idle_timeout}m</p>
                    <p className="text-[9px] text-muted-foreground uppercase">Idle Timeout</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Badge variant="outline" className="text-[10px] font-mono">{lab.vm_size}</Badge>
                  <Badge variant="outline" className="text-[10px]">{lab.protocol}</Badge>
                  <Badge variant="outline" className="text-[10px]">{lab.region}</Badge>
                  {!lab.clipboard_enabled && <Badge variant="outline" className="text-[10px] text-warning border-warning/30">No Clipboard</Badge>}
                </div>
                {lab.status === 'published' && (
                  <Button size="sm" className="w-full gap-2" disabled={launchingId === lab.id} onClick={() => handleLaunchLab(lab)}>
                    {launchingId === lab.id ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Provisioning...</> : <><Play className="h-3.5 w-3.5" /> Launch Lab</>}
                  </Button>
                )}
              </motion.div>
            ))}
          </div>
        )}

        <VmBindingDialog
          open={bindingOpen}
          onOpenChange={(o) => { setBindingOpen(o); if (!o) setBindingLab(null); }}
          lab={bindingLab}
          accounts={providerAccounts}
        />

        {/* Create/Edit Dialog */}
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
            <DialogHeader><DialogTitle>{editingLab ? 'Edit Lab Template' : 'Create Lab Template'}</DialogTitle></DialogHeader>
            <div className="space-y-4 py-2">
              <div className="space-y-2">
                <Label>Lab Name</Label>
                <Input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="e.g. Azure Fundamentals" />
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>Description</Label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="gap-1.5 text-primary hover:bg-primary/10 h-7 text-xs"
                    disabled={!form.name.trim() || genLoading}
                    onClick={async () => {
                      setGenLoading(true);
                      try {
                        const { data: result, error } = await supabase.functions.invoke("ai-assistant", {
                          body: { type: "lab_description", data: { name: form.name, protocol: form.protocol, vm_size: form.vm_size, os_image: form.os_image, duration: form.duration } },
                        });
                        if (!error && result?.insight) setForm(f => ({ ...f, description: result.insight }));
                      } catch { /* non-fatal: generation failure already surfaced to the user */ } finally { setGenLoading(false); }
                    }}
                  >
                    {genLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
                    Generate with AI
                  </Button>
                </div>
                <Textarea value={form.description} onChange={e => setForm({ ...form, description: e.target.value })} placeholder="Lab description..." rows={2} />
              </div>
              <div className="space-y-2">
                <Label>Cloud Provider</Label>
                <Select
                  value={form.provider}
                  onValueChange={v => {
                    const provider = v as CloudProvider;
                    setForm(f => ({ ...f, ...providerDefaults(provider) }));
                    setPinnedImage(null);
                    setGalleryImages([]);
                    setGalleryError(null);
                    setGalleryFetchedAt(null);
                  }}
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="azure">Microsoft Azure</SelectItem>
                    <SelectItem value="aws">Amazon Web Services (EC2)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Resource Provider ({form.provider === "aws" ? "AWS" : "Azure"} account)</Label>
                <Select
                  value={form.provider_account_id}
                  onValueChange={v => {
                    setForm({ ...form, provider_account_id: v, gallery_image_id: '', gallery_image_label: '' });
                    setPinnedImage(null);
                    if (form.provider === "azure") loadGalleryImages(v);
                  }}
                >
                  <SelectTrigger><SelectValue placeholder="Select a resource provider account" /></SelectTrigger>
                  <SelectContent>
                    {accountsForProvider.map(a => (
                      <SelectItem key={a.id} value={a.id}>
                        {a.display_name}{a.is_default ? " (default)" : ""}
                        {a.default_region ? ` · ${a.default_region}` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {accountsLoading && (
                  <p className="text-xs text-muted-foreground flex items-center gap-2">
                    <Loader2 className="h-3 w-3 animate-spin" /> Checking eligible {form.provider === "aws" ? "AWS" : "Azure"} accounts…
                  </p>
                )}
                {(() => {
                  const reason = providerUnavailableReason();
                  if (!reason) return null;
                  return (
                    <div className="rounded-md border border-warning/40 bg-warning/5 p-3 space-y-2">
                      <p className="text-xs font-medium flex items-center gap-2 text-warning">
                        <AlertTriangle className="h-3.5 w-3.5" /> {reason.title}
                      </p>
                      <p className="text-xs text-muted-foreground">{reason.detail}</p>
                      <ul className="text-xs text-muted-foreground list-disc pl-4 space-y-1">
                        {reason.fixes.filter(Boolean).map(f => <li key={f}>{f}</li>)}
                      </ul>
                      <div className="flex gap-2 pt-1">
                        <Button type="button" size="sm" variant="outline" className="h-7 text-xs gap-1" onClick={fetchProviderAccounts}>
                          <RefreshCw className="h-3 w-3" /> Re-check
                        </Button>
                        <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => navigate("/admin/resource-providers")}>
                          Open Resource Providers
                        </Button>
                      </div>
                    </div>
                  );
                })()}
              </div>


              {form.provider === "azure" && (<>
              {/* Compute Image Gallery */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label className="flex items-center gap-2">
                    <ImageIcon className="h-3.5 w-3.5 text-primary" /> Compute Image Gallery
                  </Label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 gap-1.5 text-xs"
                    disabled={!form.provider_account_id || galleryLoading}
                    onClick={() => loadGalleryImages(form.provider_account_id, true)}
                  >
                    {galleryLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                    Refresh images
                  </Button>
                </div>

                {form.provider_account_id && (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2">
                      <div className="relative flex-1">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          value={gallerySearch}
                          onChange={e => setGallerySearch(e.target.value)}
                          placeholder="Search images by name, publisher, offer, SKU…"
                          className="h-8 pl-8 text-xs"
                        />
                      </div>
                      {galleryFiltersActive && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-8 text-xs"
                          onClick={() => { setGallerySearch(""); setGalleryFilters({ publisher: ALL, offer: ALL, sku: ALL, version: ALL }); }}
                        >
                          Clear
                        </Button>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      {(["publisher", "offer", "sku", "version"] as const).map(key => (
                        <Select
                          key={key}
                          value={galleryFilters[key]}
                          onValueChange={v => setGalleryFilters(prev => ({ ...prev, [key]: v }))}
                        >
                          <SelectTrigger className="h-8 text-xs capitalize">
                            <SelectValue placeholder={key} />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={ALL} className="capitalize">Any {key}</SelectItem>
                            {uniqueValues(key).map(v => (
                              <SelectItem key={v} value={v}>{key === "version" ? `v${v}` : v}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ))}
                    </div>
                    <p className="text-[10px] text-muted-foreground">
                      {filteredGalleryImages.length} of {galleryImages.length} image definitions
                      {galleryFetchedAt ? ` · last refreshed ${new Date(galleryFetchedAt).toLocaleTimeString()}` : ""}
                    </p>
                  </div>
                )}

                <Select
                  value={form.gallery_image_id || "__marketplace__"}
                  onValueChange={v => {
                    if (v === "__marketplace__") {
                      setForm({ ...form, gallery_image_id: '', gallery_image_label: '' });
                      setPinnedImage(null);
                      return;
                    }
                    const picked = galleryImages.find(g => g.id === v);
                    setPinnedImage(picked ? { ...picked } : null);
                    setForm({
                      ...form,
                      gallery_image_id: v,
                      gallery_image_label: picked?.label ?? '',
                      os_image: picked ? `${picked.label}${picked.version ? ` (${picked.version})` : ''}` : form.os_image,
                      protocol: picked?.osType?.toLowerCase() === "windows" ? "RDP" : picked ? "SSH" : form.protocol,
                    });
                  }}
                  disabled={!form.provider_account_id}
                >
                  <SelectTrigger><SelectValue placeholder="Default marketplace image" /></SelectTrigger>
                  <SelectContent className="max-w-[520px]">
                    <SelectItem value="__marketplace__">Default marketplace image (Windows Server / Ubuntu)</SelectItem>
                    {filteredGalleryImages.map(img => (
                      <SelectItem key={img.id} value={img.id}>
                        <span className="flex flex-col items-start gap-0.5 py-0.5">
                          <span className="text-sm">{img.label}</span>
                          <span className="text-[10px] text-muted-foreground">
                            {[img.publisher, img.offer, img.sku].filter(Boolean).join(" / ") || img.osType}
                            {img.version ? ` · v${img.version}` : ""} · {img.location}
                          </span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {galleryError && <p className="text-xs text-destructive">{galleryError}</p>}
                {!galleryError && galleryImages.length > 0 && filteredGalleryImages.length === 0 && (
                  <p className="text-xs text-muted-foreground">No images match the current search and filters.</p>
                )}
                {!galleryError && form.provider_account_id && !galleryLoading && galleryImages.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    No Compute Gallery images found on this subscription — the default marketplace image will be used.
                  </p>
                )}

                {/* Version pinning: the chosen version never changes on refresh — we only warn. */}
                {form.gallery_image_id && !galleryLoading && galleryImages.length > 0 && (() => {
                  const stillAvailable = galleryImages.some(g => g.id === form.gallery_image_id);
                  const ref = pinnedImage ?? galleryImages.find(g => g.id === form.gallery_image_id) ?? null;
                  const latest = ref
                    ? galleryImages.find(g => g.galleryName === ref.galleryName && g.imageName === ref.imageName)
                    : undefined;
                  if (stillAvailable) {
                    return (
                      <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <Lock className="h-3 w-3 text-primary" />
                        Version pinned{ref?.version ? ` to v${ref.version}` : ""} — refreshing the gallery will not change it.
                      </p>
                    );
                  }
                  return (
                    <div className="rounded-md border border-warning/40 bg-warning/5 p-3 space-y-2">
                      <p className="flex items-start gap-1.5 text-xs text-warning">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                          The pinned image version{ref?.version ? ` (v${ref.version})` : ""} is no longer available in this
                          gallery. Provisioning will fail until you pick an available version.
                        </span>
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {latest && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs"
                            onClick={() => {
                              setPinnedImage({ ...latest });
                              setForm(f => ({
                                ...f,
                                gallery_image_id: latest.id,
                                gallery_image_label: latest.label,
                                os_image: `${latest.label}${latest.version ? ` (${latest.version})` : ''}`,
                              }));
                              toast({ title: "Pinned to latest", description: `${latest.label}${latest.version ? ` v${latest.version}` : ""}` });
                            }}
                          >
                            Pin latest{latest.version ? ` (v${latest.version})` : ""}
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 text-xs"
                          onClick={() => {
                            setPinnedImage(null);
                            setForm(f => ({ ...f, gallery_image_id: '', gallery_image_label: '' }));
                          }}
                        >
                          Use marketplace image
                        </Button>
                      </div>
                    </div>
                  );
                })()}



                {form.gallery_image_id && (() => {
                  const sel = galleryImages.find(g => g.id === form.gallery_image_id) ?? pinnedImage;
                  return (
                    <div className="rounded-md border border-border bg-muted/30 p-3 space-y-2">
                      {sel ? (
                        <>
                          <div className="flex items-center justify-between gap-2">
                            <p className="text-xs font-medium text-foreground">{sel.imageName}</p>
                            <span className="text-[10px] rounded bg-primary/10 text-primary px-1.5 py-0.5">
                              {sel.osType}{sel.osState ? ` · ${sel.osState}` : ""}
                            </span>
                          </div>
                          {sel.description && (
                            <p className="text-[11px] text-muted-foreground">{sel.description}</p>
                          )}
                          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px]">
                            {[
                              ["Gallery", sel.galleryName],
                              ["Publisher", sel.publisher ?? "—"],
                              ["Offer", sel.offer ?? "—"],
                              ["SKU", sel.sku ?? "—"],
                              ["Version", sel.version ? `v${sel.version}` : "—"],
                              ["Versions available", String(sel.versionCount)],
                              ["Region", sel.location],
                              ["Last updated", sel.publishedDate ? new Date(sel.publishedDate).toLocaleString() : "—"],
                            ].map(([k, v]) => (
                              <div key={k} className="flex justify-between gap-2">
                                <dt className="text-muted-foreground">{k}</dt>
                                <dd className="text-foreground text-right truncate" title={v}>{v}</dd>
                              </div>
                            ))}
                          </dl>
                        </>
                      ) : (
                        <p className="text-[11px] text-muted-foreground">
                          Saved image selected. Use “Refresh images” to load its details from Azure.
                        </p>
                      )}
                      <p className="text-[10px] font-mono text-muted-foreground break-all">{form.gallery_image_id}</p>
                    </div>
                  );
                })()}
              </div>
              </>)}
              {form.provider === "aws" && (
                <div className="space-y-2">
                  <Label className="flex items-center gap-2">
                    <ImageIcon className="h-3.5 w-3.5 text-primary" /> AMI (optional)
                  </Label>
                  <Input
                    value={form.gallery_image_id}
                    onChange={e => setForm({ ...form, gallery_image_id: e.target.value.trim(), gallery_image_label: e.target.value.trim() })}
                    placeholder="ami-0abcdef1234567890"
                  />
                  <p className="text-xs text-muted-foreground">
                    Leave blank to launch the latest AWS-published AMI that matches the OS image below.
                  </p>
                </div>
              )}
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Protocol</Label>
                  <Select value={form.protocol} onValueChange={v => setForm({ ...form, protocol: v, os_image: v === 'RDP' ? 'Windows Server 2022' : 'Ubuntu 22.04 LTS' })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="RDP">RDP (Windows)</SelectItem>
                      <SelectItem value="SSH">SSH (Linux)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>{form.provider === "aws" ? "Instance Type" : "VM Size"}</Label>
                  <Select value={form.vm_size} onValueChange={v => setForm({ ...form, vm_size: v })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {VM_SIZES[form.provider].map(o => (
                        <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="space-y-2">
                <Label>OS Image</Label>
                <Select
                  value={form.os_image}
                  onValueChange={v => {
                    const opt = OS_IMAGES[form.provider].find(o => o.value === v);
                    setForm({ ...form, os_image: v, protocol: opt?.protocol ?? form.protocol });
                  }}
                >
                  <SelectTrigger><SelectValue placeholder="Select an OS image" /></SelectTrigger>
                  <SelectContent>
                    {OS_IMAGES[form.provider].map(o => (
                      <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                    ))}
                    {!OS_IMAGES[form.provider].some(o => o.value === form.os_image) && form.os_image && (
                      <SelectItem value={form.os_image}>{form.os_image}</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Duration (minutes)</Label>
                  <Input type="number" value={form.duration} onChange={e => setForm({ ...form, duration: Number(e.target.value) })} />
                </div>
                <div className="space-y-2">
                  <Label>Idle Timeout (minutes)</Label>
                  <Input type="number" value={form.idle_timeout} onChange={e => setForm({ ...form, idle_timeout: Number(e.target.value) })} />
                </div>
              </div>
              <div className="space-y-2">
                <Label>Region</Label>
                <Select value={form.region} onValueChange={v => setForm({ ...form, region: v })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {REGIONS[form.provider].map(o => (
                      <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Status</Label>
                <Select value={form.status} onValueChange={v => setForm({ ...form, status: v })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="published">Published</SelectItem>
                    <SelectItem value="draft">Draft</SelectItem>
                    <SelectItem value="archived">Archived</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center justify-between rounded-lg bg-muted/50 p-3">
                <div>
                  <p className="text-sm text-foreground">Clipboard Access</p>
                  <p className="text-xs text-muted-foreground">Allow copy/paste between host and VM</p>
                </div>
                <Switch checked={form.clipboard_enabled} onCheckedChange={v => setForm({ ...form, clipboard_enabled: v })} />
              </div>
              <div className="flex items-center justify-between rounded-lg bg-muted/50 p-3">
                <div>
                  <p className="text-sm text-foreground">File Transfer</p>
                  <p className="text-xs text-muted-foreground">Allow file upload/download</p>
                </div>
                <Switch checked={form.file_transfer_enabled} onCheckedChange={v => setForm({ ...form, file_transfer_enabled: v })} />
              </div>
            </div>
            {editingLab && (
              <div className="mt-6 space-y-3 border-t border-border pt-4">
                <p className="text-sm font-semibold">Keys &amp; folders for learners</p>
                <LabWorkbenchManager labTemplateId={editingLab.id} />
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => setDialogOpen(false)}>Cancel</Button>
              <Button onClick={handleSave} disabled={!form.name.trim()}>{editingLab ? 'Save Changes' : 'Create Lab'}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Assign Users Dialog */}
        <Dialog open={assignDialogOpen} onOpenChange={setAssignDialogOpen}>
          <DialogContent className="max-w-3xl">
            <DialogHeader><DialogTitle>Assign Users — {assigningLab?.name}</DialogTitle></DialogHeader>
            {assignLoading ? (
              <div className="flex items-center justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {[
                  {
                    title: "Instructors",
                    subtitle: "Assigned instructors can manage this lab's learner activity.",
                    people: instructors,
                    assignedIds: assignedInstructorIds,
                    empty: "No instructors found. Promote a user to instructor role first.",
                    assign: handleAssign,
                    unassign: handleUnassign,
                  },
                  {
                    title: "Students",
                    subtitle: "Only assigned students can see and launch this VM lab.",
                    people: students,
                    assignedIds: assignedStudentIds,
                    empty: "No students found yet.",
                    assign: handleAssignStudent,
                    unassign: handleUnassignStudent,
                  },
                ].map(col => (
                  <div key={col.title} className="rounded-xl border border-border p-3 space-y-3">
                    <div>
                      <p className="text-sm font-semibold text-foreground">{col.title}</p>
                      <p className="text-xs text-muted-foreground">{col.subtitle}</p>
                    </div>
                    {col.people.length === 0 ? (
                      <p className="text-xs text-muted-foreground py-6 text-center">{col.empty}</p>
                    ) : (
                      <div className="space-y-2 max-h-72 overflow-y-auto">
                        {col.people.map(person => {
                          const isAssigned = col.assignedIds.includes(person.user_id);
                          return (
                            <div key={person.user_id} className="flex items-center justify-between gap-2 rounded-lg border border-border p-3">
                              <div className="min-w-0">
                                <p className="text-sm font-medium text-foreground truncate">{person.display_name}</p>
                                <p className="text-xs text-muted-foreground truncate">{person.email}</p>
                              </div>
                              {isAssigned ? (
                                <Button size="sm" variant="outline" className="gap-1 text-destructive hover:text-destructive shrink-0" onClick={() => col.unassign(person.user_id)}>
                                  <X className="h-3 w-3" /> Remove
                                </Button>
                              ) : (
                                <Button size="sm" variant="outline" className="gap-1 shrink-0" onClick={() => col.assign(person.user_id)}>
                                  <UserPlus className="h-3 w-3" /> Assign
                                </Button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </DialogContent>
        </Dialog>


        {/* Delete Confirmation Dialog */}
        <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete Lab Template</AlertDialogTitle>
              <AlertDialogDescription>
                Are you sure you want to delete <strong>{deletingLab?.name}</strong>? This action cannot be undone. All associated assignments will also be removed.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={handleDelete} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </DashboardLayout>
  );
}
