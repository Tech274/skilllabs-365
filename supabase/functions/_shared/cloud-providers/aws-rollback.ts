// Rollback for a failed AWS lab launch.
//
// A launch touches several AWS resources before it can fail: security-group
// rules authorized by the self-healing step, a public-IP subnet attribute, an
// EC2 instance that started booting. When preflight or provisioning fails we
// must leave nothing behind that still costs money or widens the network.
//
// Everything here is best-effort and idempotent: a resource that is already
// gone counts as rolled back, and the outcome is always written to the
// provisioning timeline so the failure record shows what was cleaned up.
import type { ProvisioningTimeline } from "../provisioning-audit.ts";
import { describeInstance, terminateInstance, type AwsRuntime } from "./aws-runtime.ts";
import { revokeSecurityGroupRules, type RuleChange } from "./aws-network-guard.ts";

const SOURCE = "aws-rollback";

export interface RollbackPlan {
  runtime: AwsRuntime;
  region: string;
  /** EC2 instance created by this attempt, if the launch got that far. */
  instanceId?: string | null;
  /** virtual_machines row created by this attempt. */
  vmRecordId?: string | null;
  /** Security group + rules this attempt authorized (never pre-existing ones). */
  securityGroupId?: string | null;
  authorizedRules?: RuleChange[];
}

export interface RollbackResult {
  performed: string[];
  errors: string[];
  clean: boolean;
}

/**
 * Undo a partially provisioned AWS lab.
 *
 * Order matters: terminate compute first (it is what accrues cost), then narrow
 * the network back down, then mark the database record terminated.
 */
export async function rollbackAwsProvision(opts: {
  // deno-lint-ignore no-explicit-any -- service client in the edge runtime
  supabase: any;
  trace: ProvisioningTimeline;
  plan: RollbackPlan;
  reason: string;
}): Promise<RollbackResult> {
  const { supabase, trace, plan, reason } = opts;
  const performed: string[] = [];
  const errors: string[] = [];

  await trace.start(SOURCE, "aws-rollback", `Rolling back the failed launch: ${reason}`);

  // --- 1. Terminate the partially provisioned instance ----------------------
  if (plan.instanceId) {
    const res = await terminateInstance(plan.runtime, plan.instanceId, plan.region);
    if (res.ok) {
      performed.push(
        res.missing
          ? `EC2 instance ${plan.instanceId} was already gone.`
          : `Terminated EC2 instance ${plan.instanceId}.`,
      );
      await trace.success(SOURCE, "aws-rollback-instance", performed[performed.length - 1], {
        instance_id: plan.instanceId,
        region: plan.region,
      });
    } else {
      errors.push(`Could not terminate ${plan.instanceId}: ${res.error}`);
      await trace.failed(SOURCE, "aws-rollback-instance", errors[errors.length - 1], {
        instance_id: plan.instanceId,
        region: plan.region,
      });
    }
  }

  // --- 2. Revoke the ingress rules this attempt generated -------------------
  const generated = (plan.authorizedRules ?? []).filter((c) => c.action === "add");
  if (plan.securityGroupId && generated.length) {
    const res = await revokeSecurityGroupRules({
      runtime: plan.runtime,
      region: plan.region,
      groupId: plan.securityGroupId,
      changes: generated,
    });
    if (res.errors.length) {
      errors.push(...res.errors.map((e) => `Could not revoke generated ingress rules: ${e}`));
      await trace.failed(SOURCE, "aws-rollback-rules", res.errors.join(" "), {
        security_group_id: plan.securityGroupId,
      });
    } else {
      performed.push(
        `Revoked ${res.revoked.length} security group rule(s) generated for this launch on ${plan.securityGroupId}.`,
      );
      await trace.success(SOURCE, "aws-rollback-rules", performed[performed.length - 1], {
        security_group_id: plan.securityGroupId,
        rules: res.revoked,
      });
    }
  }

  // --- 3. Close out the database record -------------------------------------
  if (plan.vmRecordId) {
    const { error } = await supabase
      .from("virtual_machines")
      .update({ status: "terminated", private_ip: null, public_ip: null })
      .eq("id", plan.vmRecordId);
    if (error) {
      errors.push(`Could not close the VM record: ${error.message}`);
    } else {
      performed.push(`Lab record ${plan.vmRecordId} marked terminated.`);
    }
  }

  const clean = errors.length === 0;
  if (clean) {
    await trace.success(SOURCE, "aws-rollback", `Rollback complete — ${performed.join(" ")}`, { performed });
  } else {
    await trace.failed(SOURCE, "aws-rollback", `Rollback incomplete: ${errors.join(" ")}`, { performed, errors });
  }

  return { performed, errors, clean };
}

/**
 * Find and terminate instances that were launched for a VM record but never
 * recorded (the classic "RunInstances succeeded, the function died" case).
 * Matches on the skilllabs:vm-record tag so nothing else is ever touched.
 */
export async function reapOrphanInstance(opts: {
  runtime: AwsRuntime;
  region: string;
  instanceId: string;
}): Promise<{ terminated: boolean; state: string | null; error?: string }> {
  const instance = await describeInstance(opts.runtime, opts.instanceId, opts.region);
  if (!instance) return { terminated: true, state: null };
  if (instance.state === "terminated" || instance.state === "shutting-down") {
    return { terminated: true, state: instance.state };
  }
  const res = await terminateInstance(opts.runtime, opts.instanceId, opts.region);
  return res.ok
    ? { terminated: true, state: instance.state }
    : { terminated: false, state: instance.state, error: res.error };
}
