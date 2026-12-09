/**
 * Phase 6 — learner-facing translation of VM lab binding readiness.
 *
 * `provision-lab` returns a structured `VM_BINDING_BLOCKED` payload when an
 * admin's provider binding is incomplete. Students should never see raw cloud
 * field names ("subnet_id", "image_reference"), so this module maps blockers to
 * plain-language checklist items grouped by what an admin has to do.
 */

export interface VmBindingBlocker {
  field: string;
  message: string;
}

export interface VmBindingBlockedPayload {
  code?: string;
  error?: string;
  provider?: string;
  lab_template_id?: string;
  blockers?: VmBindingBlocker[];
  warnings?: VmBindingBlocker[];
  missing_fields?: string[];
}

export type VmReadinessArea = "provider" | "network" | "image" | "credential" | "gateway" | "session" | "other";

export interface VmReadinessChecklistItem {
  field: string;
  area: VmReadinessArea;
  /** Short, non-technical label shown to the learner. */
  label: string;
  /** What the administrator has to do. */
  detail: string;
}

const AREA_BY_FIELD: Record<string, VmReadinessArea> = {
  binding: "provider",
  provider: "provider",
  provider_account: "provider",
  subscription_id: "provider",
  account_id: "provider",
  project_id: "provider",
  resource_group: "provider",
  region: "provider",
  zone: "provider",
  vnet_id: "network",
  subnet_id: "network",
  subnet: "network",
  network: "network",
  vpc_id: "network",
  security_group_id: "network",
  network_security_group_id: "network",
  firewall_tags: "network",
  vm_size: "image",
  instance_type: "image",
  machine_type: "image",
  image_reference: "image",
  ami_id: "image",
  image_project: "image",
  image_family: "image",
  image_id: "image",
  gcp_image_source: "image",
  admin_username: "credential",
  admin_password_source: "credential",
  key_pair_name: "credential",
  instance_profile_arn: "credential",
  service_account: "credential",
  client_secret: "credential",
  credentials: "credential",
  guacamole_connection_mode: "gateway",
  connection_protocol: "gateway",
  guacamole_gateway_cidr: "gateway",
  idle_timeout_minutes: "session",
  max_session_minutes: "session",
};

export const VM_READINESS_AREA_LABEL: Record<VmReadinessArea, string> = {
  provider: "Cloud subscription",
  network: "Lab network",
  image: "Machine image and size",
  credential: "Sign-in credentials",
  gateway: "Remote connection",
  session: "Session limits",
  other: "Other setup",
};

const LEARNER_LABEL: Record<VmReadinessArea, string> = {
  provider: "Cloud account is not fully configured",
  network: "Lab network is not configured",
  image: "Machine image or size is missing",
  credential: "Lab sign-in credentials are not set",
  gateway: "Remote connection settings are missing",
  session: "Session time limits are invalid",
  other: "Additional configuration is required",
};

export function vmReadinessArea(field: string): VmReadinessArea {
  return AREA_BY_FIELD[field] ?? "other";
}

/** True when a provisioning failure payload is a binding-readiness block. */
export function isVmBindingBlocked(payload: unknown): payload is VmBindingBlockedPayload {
  if (!payload || typeof payload !== "object") return false;
  const p = payload as VmBindingBlockedPayload;
  return p.code === "VM_BINDING_BLOCKED" || (Array.isArray(p.blockers) && p.blockers.length > 0);
}

/** Group blockers into a de-duplicated, learner-readable checklist. */
export function vmReadinessChecklist(
  blockers: VmBindingBlocker[] | null | undefined,
): VmReadinessChecklistItem[] {
  const seen = new Set<string>();
  const items: VmReadinessChecklistItem[] = [];
  for (const b of blockers ?? []) {
    const field = String(b?.field ?? "").trim() || "other";
    if (seen.has(field)) continue;
    seen.add(field);
    const area = vmReadinessArea(field);
    items.push({
      field,
      area,
      label: LEARNER_LABEL[area],
      detail: String(b?.message ?? "").trim() || "An administrator must finish configuring this lab.",
    });
  }
  return items;
}

/** One-line summary for the learner card header. */
export function vmReadinessSummary(items: VmReadinessChecklistItem[]): string {
  if (items.length === 0) return "This lab is ready to launch.";
  const areas = [...new Set(items.map((i) => VM_READINESS_AREA_LABEL[i.area]))];
  return `Waiting on your administrator: ${areas.join(", ")}.`;
}
