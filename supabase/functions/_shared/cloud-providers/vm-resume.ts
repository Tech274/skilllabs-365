/**
 * Persistent lab REMINT / resume.
 *
 * Learner Leave soft-stops (deallocates) the VM but keeps the allocation.
 * A Start inside the grant + template window (and with wallet minutes remaining)
 * must power the SAME VM back on — never create or destroy on Start.
 *
 * Soft-expiry (end_date EOD IST, or minutes exhausted) also deallocates + notifies.
 * Exhausted wallet blocks Start; the VM is held, never silently terminated.
 *
 * AWS: Start must be describe-first. Leave can report cloud_stop_ok:false while
 * EC2 is still `running`/`stopping`; calling StartInstances then fails with
 * IncorrectInstanceState. We describe, treat running/pending as success, wait
 * out `stopping`, and surface the real AWS Code/Message on failure.
 */

import { describeAwsInstance, ec2Action, resolveAwsRuntime } from "./aws-runtime.ts";
import { resolveAzureRuntime } from "./azure-runtime.ts";

type SupabaseLike = {
  from: (table: string) => any;
};

/** Statuses that mean "allocation exists, compute is simply off". */
export const RESUMABLE_VM_STATUSES = ["deallocated", "stopped"] as const;
/** Statuses that mean "allocation exists and is live" — hand it straight back. */
export const LIVE_VM_STATUSES = ["provisioning", "starting", "running", "idle"] as const;

export type ResumableVm = {
  id: string;
  status: string;
  azure_vm_id: string | null;
  private_ip: string | null;
  provider_account_id: string | null;
  expires_at: string | null;
  /** Prefer this region for AWS StartInstances (same allocation). */
  region?: string | null;
};

/** Outcome of a cloud Start — never a bare boolean, Ops needs the detail. */
export type StartCloudVmResult = {
  ok: boolean;
  detail?: string;
  awsState?: string;
};

/** Newest reusable VM this learner already holds for this template, if any. */
export async function findResumableVm(
  supabase: SupabaseLike,
  args: { userId: string; labTemplateId: string },
): Promise<ResumableVm | null> {
  const { data } = await supabase
    .from("virtual_machines")
    .select("id, status, azure_vm_id, private_ip, provider_account_id, expires_at, region")
    .eq("user_id", args.userId)
    .eq("lab_template_id", args.labTemplateId)
    .in("status", [...LIVE_VM_STATUSES, ...RESUMABLE_VM_STATUSES])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as ResumableVm | null) ?? null;
}

function extractAzureVmName(id: string): string {
  const parts = id.split("/");
  return parts[parts.length - 1] || id;
}

async function azureToken(rt: { tenantId: string; clientId: string; clientSecret: string }): Promise<string> {
  const res = await fetch(`https://login.microsoftonline.com/${rt.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: rt.clientId,
      client_secret: rt.clientSecret,
      scope: "https://management.azure.com/.default",
    }),
  });
  if (!res.ok) throw new Error(`Azure token request failed (${res.status})`);
  return (await res.json()).access_token as string;
}

/** Pull `<Code>…</Code><Message>…</Message>` out of an EC2 error response. */
export function parseAwsEc2ErrorXml(xml: string): string {
  const code = xml.match(/<Code>([^<]+)<\/Code>/)?.[1]?.trim();
  const message = xml.match(/<Message>([^<]+)<\/Message>/)?.[1]?.trim();
  if (code && message) return `${code}: ${message}`;
  if (code) return code;
  if (message) return message;
  return xml.trim().slice(0, 300);
}

const STOPPING_POLL_MS = 6_000;
const STOPPING_TIMEOUT_MS = 90_000;

/**
 * Power the existing allocation back on. The VM row is never deleted or
 * recreated here.
 */
export async function startCloudVm(
  supabase: SupabaseLike,
  provider: string,
  vm: ResumableVm,
): Promise<StartCloudVmResult> {
  if (!vm.azure_vm_id) return { ok: false, detail: "VM has no cloud instance id" };

  if (provider === "aws") {
    const rt = await resolveAwsRuntime(supabase, vm.provider_account_id);
    if (vm.region) rt.defaultRegion = String(vm.region);

    let state: string;
    try {
      state = (await describeAwsInstance(rt, vm.azure_vm_id)).state;
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      console.error("startCloudVm describe failed", detail);
      return { ok: false, detail };
    }

    if (state === "running" || state === "pending") {
      // Already live (Leave's Stop never landed) — idempotent success.
      return { ok: true, awsState: state };
    }
    if (state === "terminated" || state === "shutting-down") {
      return {
        ok: false,
        awsState: state,
        detail: `Instance is ${state} and cannot be started. The allocation is gone on the cloud side.`,
      };
    }
    if (state === "stopping") {
      const deadline = Date.now() + STOPPING_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, STOPPING_POLL_MS));
        try {
          state = (await describeAwsInstance(rt, vm.azure_vm_id)).state;
        } catch (e) {
          const detail = e instanceof Error ? e.message : String(e);
          console.error("startCloudVm describe (stopping poll) failed", detail);
          return { ok: false, awsState: "stopping", detail };
        }
        if (state !== "stopping") break;
      }
      if (state === "running" || state === "pending") return { ok: true, awsState: state };
      if (state === "stopping") {
        return {
          ok: false,
          awsState: "stopping",
          detail: "Instance is still stopping after 90s — try Start again in a moment.",
        };
      }
    }

    const res = await ec2Action(rt, "StartInstances", { "InstanceId.1": vm.azure_vm_id });
    if (!res.ok) {
      const detail = parseAwsEc2ErrorXml(res.text);
      console.error(`StartInstances failed (${res.status}): ${detail}`);
      return { ok: false, awsState: state, detail };
    }
    return { ok: true, awsState: state };
  }

  const rt = await resolveAzureRuntime(supabase, vm.provider_account_id);
  const token = await azureToken(rt);
  const name = extractAzureVmName(vm.azure_vm_id);
  const res = await fetch(
    `https://management.azure.com/subscriptions/${rt.subscriptionId}/resourceGroups/${rt.resourceGroup}` +
      `/providers/Microsoft.Compute/virtualMachines/${name}/start?api-version=2023-03-01`,
    { method: "POST", headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    console.error(`Azure start failed for ${name} (${res.status}): ${detail}`);
    return { ok: false, detail: `Azure start failed (${res.status}): ${detail}` };
  }
  return { ok: true };
}
