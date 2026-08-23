// AWS lab provisioning flow — the EC2 counterpart of the Azure path in
// provision-lab/index.ts. Kept in _shared so cleanup/status functions can reuse
// the same runtime helpers.
import type { ProvisioningTimeline } from "../provisioning-audit.ts";
import { rollbackAwsProvision } from "./aws-rollback.ts";
import type { RuleChange } from "./aws-network-guard.ts";
import { selectAwsRegion, type RegionSelection } from "./aws-region-select.ts";
import {
  awsCredentials, awsHourlyRate, AwsConfigError, buildLabTags, ensureAwsNetwork,
  instanceStatusEvents, resolveAwsImage, resolveAwsRuntime,
  resolveInstanceType, runLabInstance, listSubnets, type AwsRuntime, type AwsInstance,
} from "./aws-runtime.ts";
import {
  gatewaySourceCidrs, healLabNetwork, labPortRules, validateLabNetwork,
} from "./aws-network-guard.ts";


const SOURCE = "provision-lab";

/** Password that satisfies both Linux PAM and Windows complexity policies. */
function generateLabPassword(): string {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnpqrstuvwxyz", "23456789", "!@#%^*-_"];
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const all = sets.join("");
  const chars = sets.map((set, i) => set[bytes[i] % set.length]);
  for (let i = sets.length; i < bytes.length; i++) chars.push(all[bytes[i] % all.length]);
  return chars.join("");
}

export interface AwsProvisionResult {
  vm_id: string;
  instance_id: string;
  private_ip: string | null;
  public_ip: string | null;
  status: string;
  provider: "aws";
  region: string;
  vpc_id: string;
  subnet_id: string;
  security_group_id: string;
  ami_id: string;
  instance_type: string;
  hourly_rate: number;
  tags: Record<string, string>;
  network_guidance: string[];
  region_selection: RegionSelection;
}

export async function provisionAwsLab(opts: {
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  supabase: any;
  trace: ProvisioningTimeline;
  userId: string;
  userEmail: string | null;
  // deno-lint-ignore no-explicit-any -- lab_templates row
  template: any;
  correlationId: string;
}): Promise<AwsProvisionResult> {
  const { supabase, trace, userId, userEmail, template } = opts;

  await trace.start(SOURCE, "resource-provider", "Resolving the AWS resource provider account for this lab");
  const runtime: AwsRuntime = await resolveAwsRuntime(supabase, template.provider_account_id);

  // Credentials first: this is where an expired AssumeRole surfaces, and the
  // helper refreshes automatically rather than failing mid-provision.
  const creds = await awsCredentials(runtime);
  await trace.success(SOURCE, "resource-provider", `Using AWS provider "${runtime.displayName}"`, {
    account_id: runtime.accountId,
    account_default_region: runtime.region,
    template_region: template.region ?? null,
    credential_source: creds.source,
    credentials_expire_at: creds.expiresAt,
    role_arn: runtime.roleArn || null,
  });

  // --- Region strategy -----------------------------------------------------
  // The template region is only a preference: pick the first candidate region
  // that actually offers the instance type, and record why.
  const plannedInstanceType = resolveInstanceType(template.vm_size, runtime);
  await trace.start(SOURCE, "aws-region", `Selecting a region with capacity for ${plannedInstanceType}`);
  let selection: RegionSelection;
  try {
    selection = await selectAwsRegion({
      runtime,
      instanceType: plannedInstanceType,
      templateRegion: template.region,
    });
  } catch (e) {
    await trace.failed(SOURCE, "aws-region", e instanceof Error ? e.message : "No region with capacity", {
      instance_type: plannedInstanceType,
      template_region: template.region ?? null,
      account_default_region: runtime.region,
    });
    throw e;
  }
  const region = selection.region;
  await trace.success(
    SOURCE,
    "aws-region",
    selection.fallback_reason
      ? `Region ${region} chosen (${selection.source}) — ${selection.fallback_reason}`
      : `Region ${region} chosen (${selection.source})`,
    {
      region,
      region_source: selection.source,
      fallback_reason: selection.fallback_reason,
      instance_type: plannedInstanceType,
      zones: selection.zones,
      regions_evaluated: selection.evaluated,
    },
  );

  // --- Network: VPC / subnet / security group ------------------------------
  await trace.start(SOURCE, "aws-network", "Selecting VPC, subnet and security group");
  const network = await ensureAwsNetwork(runtime, region, { instanceType: plannedInstanceType });
  await trace.success(
    SOURCE,
    "aws-network",
    `Network ready: ${network.vpcId} / ${network.subnetId} / ${network.securityGroupId}`,
    { ...network },
  );
  for (const note of network.guidance) {
    await trace.skipped(SOURCE, "aws-network-guidance", note, { region });
  }

  // --- Reachability validation + least-privilege rules ---------------------
  const protocolForLab = String(template.protocol ?? "ssh").toLowerCase() === "rdp" ? "rdp" : "ssh";
  const ports = labPortRules({ protocol: template.protocol, osImage: template.os_image });
  const sourceCidrs = gatewaySourceCidrs(runtime);
  await trace.start(SOURCE, "aws-network-validate", "Checking the gateway can reach the lab ports");
  let report = await validateLabNetwork({
    runtime, region, vpcId: network.vpcId, subnetId: network.subnetId,
    securityGroupId: network.securityGroupId, ports, sourceCidrs,
  });
  // Rules this attempt authorizes are tracked so a rollback can revoke exactly
  // those and leave pre-existing ingress untouched.
  const authorizedRules: RuleChange[] = [];
  if (report.auto_fixes.length) {
    if (report.auto_fixes.includes("apply-sg-rules")) {
      authorizedRules.push(...report.rule_plan.changes.filter((c) => c.action === "add"));
    }
    const healed = await healLabNetwork({ runtime, region, report });
    for (const fix of healed.applied) await trace.success(SOURCE, "aws-network-selfheal", fix, { region });
    for (const err of healed.errors) await trace.failed(SOURCE, "aws-network-selfheal", err, { region });
    report = await validateLabNetwork({
      runtime, region, vpcId: network.vpcId, subnetId: network.subnetId,
      securityGroupId: network.securityGroupId, ports, sourceCidrs,
    });
  }
  for (const check of report.checks) {
    const msg = `${check.label}: ${check.detail}${check.remediation ? ` → ${check.remediation}` : ""}`;
    if (check.status === "fail") await trace.failed(SOURCE, `aws-net-${check.id}`, msg, check);
    else if (check.status === "warn") await trace.skipped(SOURCE, `aws-net-${check.id}`, msg, check);
    else await trace.success(SOURCE, `aws-net-${check.id}`, msg, check);
  }
  if (report.reachable) {
    await trace.success(
      SOURCE,
      "aws-network-validate",
      `Gateway reachability confirmed for ${ports.map((p) => `${p.label}/${p.port}`).join(", ")} from ${sourceCidrs.join(", ")}`,
      { rule_plan: report.rule_plan },
    );
  } else {
    const blocking = report.checks.filter((c) => c.status === "fail");
    await trace.failed(
      SOURCE,
      "aws-network-validate",
      `Lab network cannot reach the Guacamole gateway: ${blocking.map((c) => c.detail).join(" ")}`,
      { checks: blocking, rule_plan: report.rule_plan },
    );
    await rollbackAwsProvision({
      supabase,
      trace,
      plan: { runtime, region, securityGroupId: network.securityGroupId, authorizedRules },
      reason: "preflight reachability validation failed",
    });
    throw new AwsConfigError(
      `Lab network is not reachable from the Guacamole gateway: ${blocking.map((c) => c.detail).join(" ")}`,
      `Resource Providers → ${runtime.displayName} → Network (${region})`,
      blocking.map((c) => c.remediation).filter(Boolean).join(" ") ||
        "Fix the VPC routing / network ACL for the selected subnet, then retry.",
      ["subnet_id", "security_group_id"],
    );
  }


  // --- Image + size --------------------------------------------------------
  const instanceType = plannedInstanceType;
  await trace.start(SOURCE, "aws-image", "Resolving the AMI for this lab template");
  const image = await resolveAwsImage(runtime, region, {
    imageRef: template.gallery_image_id ?? null,
    osImage: template.os_image ?? null,
  });
  await trace.success(SOURCE, "aws-image", `Using AMI ${image.amiId} (${image.source})`, image);

  // --- DB record -----------------------------------------------------------
  const hourlyRate = awsHourlyRate(instanceType, region);
  const { data: vmRecord, error: vmInsertError } = await supabase
    .from("virtual_machines")
    .insert({
      user_id: userId,
      lab_template_id: template.id,
      provider: "aws",
      provider_account_id: runtime.accountId,
      region,
      vm_size: instanceType,
      status: "provisioning",
      hourly_rate: hourlyRate,
      network_info: {
        vpc_id: network.vpcId,
        subnet_id: network.subnetId,
        security_group_id: network.securityGroupId,
        availability_zone: network.availabilityZone,
        source: network.source,
        guidance: network.guidance,
        region_selection: {
          region,
          source: selection.source,
          fallback_reason: selection.fallback_reason,
          instance_type: plannedInstanceType,
          zones: selection.zones,
          evaluated: selection.evaluated,
        },
      },
      expires_at: new Date(Date.now() + (template.duration ?? 60) * 60 * 1000).toISOString(),
    })
    .select()
    .single();
  if (vmInsertError) throw new Error(`Failed to register VM: ${vmInsertError.message}`);
  trace.attach({ vmId: vmRecord.id });

  const tags = buildLabTags({
    labName: `${template.name} — ${(userEmail || userId).split("@")[0]}`,
    templateId: template.id,
    vmRecordId: vmRecord.id,
    ownerEmail: userEmail,
    ownerId: userId,
    extra: { ...runtime.extraTags, "skilllabs:region": region, "skilllabs:instance-type": instanceType },
  });

  await trace.success(SOURCE, "vm-record", "Lab instance registered and queued for provisioning", {
    instance_type: instanceType, region, hourly_rate: hourlyRate,
    region_source: selection.source, region_fallback_reason: selection.fallback_reason,
  });

  // --- Lab sign-in credentials ---------------------------------------------
  // Guacamole authenticates with a password, so the instance is bootstrapped
  // with a per-lab user via cloud-init. The secret lands in a service-role-only
  // table, never in the VM row the browser can read.
  const labUsername = "labuser";
  const labPassword = generateLabPassword();
  const isWindows = /windows/i.test(String(template.os_image ?? "")) || protocolForLab === "rdp";
  const userData = isWindows
    ? `<powershell>
$pw = ConvertTo-SecureString '${labPassword}' -AsPlainText -Force
if (Get-LocalUser -Name '${labUsername}' -ErrorAction SilentlyContinue) {
  Set-LocalUser -Name '${labUsername}' -Password $pw
} else {
  New-LocalUser -Name '${labUsername}' -Password $pw -PasswordNeverExpires -AccountNeverExpires
}
Add-LocalGroupMember -Group 'Administrators' -Member '${labUsername}' -ErrorAction SilentlyContinue
Add-LocalGroupMember -Group 'Remote Desktop Users' -Member '${labUsername}' -ErrorAction SilentlyContinue
</powershell>`
    : `#!/bin/bash
set -e
id -u ${labUsername} >/dev/null 2>&1 || useradd -m -s /bin/bash ${labUsername}
echo '${labUsername}:${labPassword}' | chpasswd
usermod -aG wheel ${labUsername} 2>/dev/null || usermod -aG sudo ${labUsername} 2>/dev/null || true
sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config
sed -i 's/^#\\?KbdInteractiveAuthentication.*/KbdInteractiveAuthentication no/' /etc/ssh/sshd_config
mkdir -p /etc/ssh/sshd_config.d
printf 'PasswordAuthentication yes\nKbdInteractiveAuthentication no\n' > /etc/ssh/sshd_config.d/60-lab.conf
systemctl restart sshd || systemctl restart ssh || true
`;

  // --- Launch --------------------------------------------------------------
  await trace.start(SOURCE, "vm-create", `Launching EC2 ${instanceType} in ${region}`);
  let instance: AwsInstance | undefined;
  try {
    try {
      instance = await runLabInstance(runtime, { region, amiId: image.amiId, instanceType, network, tags, userData });
    } catch (launchErr) {
      // Some legacy zones (us-east-1e) do not offer modern instance families and EC2 only
      // reports it at RunInstances time — retry in another zone of the same VPC.
      const msg = launchErr instanceof Error ? launchErr.message : String(launchErr);
      if (!/not supported in your requested Availability Zone|Unsupported.*Availability Zone/i.test(msg)) throw launchErr;
      const zoneMatch = msg.match(/choosing ([a-z0-9\-, ]+)/i);
      const suggested = (zoneMatch?.[1] ?? "").split(",").map((z) => z.trim().replace(/\.$/, "")).filter(Boolean);
      const alternatives = (await listSubnets(runtime, network.vpcId, region))
        .filter((s) => s.subnet_id !== network.subnetId && s.available_ips > 0)
        .filter((s) => (suggested.length ? suggested.includes(s.availability_zone) : true))
        .sort((a, b) => Number(b.map_public_ip) - Number(a.map_public_ip) || b.available_ips - a.available_ips)
        .slice(0, 3);
      if (!alternatives.length) throw launchErr;
      let lastErr: unknown = launchErr;
      for (const alt of alternatives) {
        await trace.skipped(SOURCE, "vm-create-retry",
          `${instanceType} is unavailable in ${network.availabilityZone ?? "the selected zone"}; retrying in ${alt.availability_zone}`,
          { previous_subnet: network.subnetId, subnet_id: alt.subnet_id, zone: alt.availability_zone });
        network.subnetId = alt.subnet_id;
        network.availabilityZone = alt.availability_zone;
        network.assignsPublicIp = alt.map_public_ip;
        try {
          instance = await runLabInstance(runtime, { region, amiId: image.amiId, instanceType, network, tags, userData });
          lastErr = null;
          break;
        } catch (retryErr) {
          lastErr = retryErr;
          if (!/not supported in your requested Availability Zone|Unsupported.*Availability Zone/i.test(
            retryErr instanceof Error ? retryErr.message : String(retryErr))) throw retryErr;
        }
      }
      if (lastErr) throw lastErr;
    }
  } catch (e) {
    await trace.failed(SOURCE, "vm-create", e instanceof Error ? e.message : "EC2 launch failed", {
      region, instance_type: instanceType, subnet_id: network.subnetId,
    });
    await rollbackAwsProvision({
      supabase,
      trace,
      plan: {
        runtime, region, vmRecordId: vmRecord.id,
        securityGroupId: network.securityGroupId, authorizedRules,
      },
      reason: e instanceof Error ? e.message : "EC2 launch failed",
    });
    throw e;
  }
  if (!instance) throw new Error("EC2 launch returned no instance");



  await supabase.from("vm_access_credentials").upsert({
    vm_id: vmRecord.id, username: labUsername, password: labPassword,
  }, { onConflict: "vm_id" });

  // Anything that fails from here on leaves a *running* instance behind, so the
  // rollback must terminate it as well as undo the network changes.
  const rollbackLaunched = (reason: string) =>
    rollbackAwsProvision({
      supabase,
      trace,
      plan: {
        runtime, region, instanceId: instance.instanceId, vmRecordId: vmRecord.id,
        securityGroupId: network.securityGroupId, authorizedRules,
      },
      reason,
    });

  try {
    await supabase.from("virtual_machines").update({
    azure_vm_id: instance.instanceId,
    private_ip: instance.privateIp,
    public_ip: instance.publicIp,
    resource_tags: tags,
    status: "provisioning",
  }).eq("id", vmRecord.id);

  await trace.success(SOURCE, "vm-create", `EC2 instance ${instance.instanceId} launched`, {
    instance_id: instance.instanceId,
    private_ip: instance.privateIp,
    availability_zone: instance.availabilityZone,
    tags,
  });

    // Early AWS-side signal for the timeline (status checks usually still init).
    for (const ev of await instanceStatusEvents(runtime, instance.instanceId, region)) {
      if (ev.status === "failed") await trace.failed(SOURCE, ev.step, ev.message, ev.detail);
      else if (ev.status === "success") await trace.success(SOURCE, ev.step, ev.message, ev.detail);
      else await trace.skipped(SOURCE, ev.step, ev.message, ev.detail);
    }
  } catch (e) {
    await rollbackLaunched(e instanceof Error ? e.message : "post-launch bookkeeping failed");
    throw e;
  }

  return {
    vm_id: vmRecord.id,
    instance_id: instance.instanceId,
    private_ip: instance.privateIp,
    public_ip: instance.publicIp,
    status: "provisioning",
    provider: "aws",
    region,
    vpc_id: network.vpcId,
    subnet_id: network.subnetId,
    security_group_id: network.securityGroupId,
    ami_id: image.amiId,
    instance_type: instanceType,
    hourly_rate: hourlyRate,
    tags,
    network_guidance: network.guidance,
    region_selection: selection,
  };
}

export { AwsConfigError };
