// Automatic extension of live AWS lab sessions.
//
// An AWS lab is only alive as long as three things hold: the STS credentials
// the platform provisions with are still valid, the network path from the
// Guacamole gateway to the instance is still open, and the lab row has not hit
// expires_at. A learner mid-exercise should not lose the box because the
// assumed role token aged out, so a few minutes before expiry the watchdog
// refreshes credentials, re-validates the network, and pushes expires_at out.
//
// Extensions are deliberately bounded: only while a session is genuinely
// active, only a fixed number of times, and never when the network check says
// the lab is already unreachable (extending a broken lab just burns money).

import {
  awsCredentials, ensureAwsNetwork, normalizeAwsRegion, resolveAwsRuntime,
} from "./aws-runtime.ts";
import { gatewaySourceCidrs, labPortRules, validateLabNetwork } from "./aws-network-guard.ts";

export const EXTEND_WINDOW_MINUTES = 5;
export const EXTENSION_MINUTES = 30;
export const MAX_EXTENSIONS = 2;
/** No extension when the learner has been idle at least this long. */
export const IDLE_CUTOFF_MINUTES = 10;
/** Hard cap on how many labs a single watchdog run will extend. */
export const MAX_EXTENSIONS_PER_RUN = 10;

export interface ExtensionOutcome {
  vm_id: string;
  extended: boolean;
  reason: string;
  new_expires_at?: string;
  attempt: number;
  credentials_refreshed?: boolean;
}

interface ExtendableVm {
  id: string;
  user_id: string | null;
  lab_template_id: string | null;
  azure_vm_id: string | null;
  provider: string;
  provider_account_id: string | null;
  region: string;
  public_ip: string | null;
  expires_at: string | null;
  // deno-lint-ignore no-explicit-any -- jsonb
  network_info: any;
}

const extensionCount = (networkInfo: unknown): number => {
  const info = (networkInfo ?? {}) as Record<string, unknown>;
  const state = (info.auto_extend ?? {}) as Record<string, unknown>;
  return Number(state.count ?? 0) || 0;
};

/**
 * Extend AWS labs that are about to expire while still in active use.
 *
 * Returns one outcome per candidate so the watchdog response explains both the
 * extensions it granted and the ones it deliberately withheld.
 */
export async function autoExtendAwsLabs(opts: {
  // deno-lint-ignore no-explicit-any -- service client
  supabase: any;
  now?: Date;
}): Promise<ExtensionOutcome[]> {
  const { supabase } = opts;
  const now = opts.now ?? new Date();
  const windowEnd = new Date(now.getTime() + EXTEND_WINDOW_MINUTES * 60_000).toISOString();

  const { data: candidates } = await supabase
    .from("virtual_machines")
    .select(
      "id, user_id, lab_template_id, azure_vm_id, provider, provider_account_id, region, public_ip, expires_at, network_info",
    )
    .eq("provider", "aws")
    .eq("status", "running")
    .not("expires_at", "is", null)
    .gt("expires_at", now.toISOString())
    .lte("expires_at", windowEnd)
    .limit(MAX_EXTENSIONS_PER_RUN);

  const outcomes: ExtensionOutcome[] = [];

  for (const vm of (candidates ?? []) as ExtendableVm[]) {
    const attempt = extensionCount(vm.network_info) + 1;
    const record = (extended: boolean, reason: string, extra: Partial<ExtensionOutcome> = {}) =>
      outcomes.push({ vm_id: vm.id, extended, reason, attempt, ...extra });

    if (attempt > MAX_EXTENSIONS) {
      record(false, `Already auto-extended ${MAX_EXTENSIONS} times; the learner must relaunch.`);
      continue;
    }

    // Only extend labs somebody is actually using right now.
    const { data: session } = await supabase
      .from("sessions")
      .select("id, last_activity_at, started_at")
      .eq("vm_id", vm.id)
      .eq("status", "active")
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!session) {
      record(false, "No active session on this lab.");
      continue;
    }
    const lastActivity = new Date(session.last_activity_at ?? session.started_at ?? now.toISOString());
    if (now.getTime() - lastActivity.getTime() > IDLE_CUTOFF_MINUTES * 60_000) {
      record(false, `Session idle for over ${IDLE_CUTOFF_MINUTES} minutes.`);
      continue;
    }

    try {
      const runtime = await resolveAwsRuntime(supabase, vm.provider_account_id ?? null);
      const region = normalizeAwsRegion(vm.region) || runtime.region;

      // Force a refresh so the next hour of provisioning/cleanup calls runs on
      // credentials that outlive the extended window.
      const creds = await awsCredentials(runtime, { forceRefresh: true });

      const { data: template } = vm.lab_template_id
        ? await supabase
          .from("lab_templates")
          .select("protocol, os_image")
          .eq("id", vm.lab_template_id)
          .maybeSingle()
        : { data: null };

      const network = await ensureAwsNetwork(runtime, region);
      const report = await validateLabNetwork({
        runtime,
        region,
        vpcId: network.vpcId,
        subnetId: network.subnetId,
        securityGroupId: network.securityGroupId,
        ports: labPortRules({ protocol: template?.protocol, osImage: template?.os_image }),
        sourceCidrs: await gatewaySourceCidrs(supabase),
      });

      const blocking = report.checks.filter((c) => c.status === "fail");
      if (blocking.length) {
        record(false, `Network is no longer reachable: ${blocking.map((c) => c.detail).join(" ")}`);
        continue;
      }

      const base = new Date(vm.expires_at ?? now.toISOString());
      const newExpiry = new Date(
        Math.max(base.getTime(), now.getTime()) + EXTENSION_MINUTES * 60_000,
      ).toISOString();

      await supabase
        .from("virtual_machines")
        .update({
          expires_at: newExpiry,
          network_info: {
            ...(vm.network_info ?? {}),
            auto_extend: {
              count: attempt,
              last_at: now.toISOString(),
              credentials_expire_at: creds.expiresAt,
            },
          },
        })
        .eq("id", vm.id)
        .eq("expires_at", vm.expires_at);

      await supabase.from("sessions").update({ expires_at: newExpiry }).eq("id", session.id);

      record(true, `Extended by ${EXTENSION_MINUTES} minutes after refreshing credentials and re-validating the network.`, {
        new_expires_at: newExpiry,
        credentials_refreshed: creds.source !== "static",
      });
    } catch (e) {
      record(false, `Extension check failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return outcomes;
}
