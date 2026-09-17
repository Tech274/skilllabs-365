import { recordAudit } from "../_shared/admin-audit.ts";
import { corsHeadersFor } from "../_shared/auth.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { mapAzureError, azureFailurePhase } from "../_shared/vm-state.ts";
import { verifyAzureSubscription, detectConfigIssue } from "../_shared/azure-preflight.ts";
import { validateAzureNetwork } from "../_shared/cloud-providers/azure-network-validate.ts";
import { vmBindingLaunchGate } from "../_shared/vm-binding-readiness.ts";
import { notifyConfigIssue } from "../_shared/config-alerts.ts";
import { correlationHeaders, correlationIdFrom, ProvisioningTimeline } from "../_shared/provisioning-audit.ts";
import { claimIdempotency, completeIdempotency, findInFlightVm, idempotencyKeyFrom, releaseIdempotency } from "../_shared/idempotency.ts";
import {
  assertVmProvisioningReady, ensureAzureResourceGroup, ensureAzureSubnet, ProviderConfigError, resolveAzureRuntime,
  validateAzureCredentials, dryRunAzureProvisioning, checkSubnetNetworkPolicy,
  resolveVmAdminPassword, vmProvisioningGaps, normalizeAzureRegion, type AzureRuntime, type SubnetResolution,
} from "../_shared/cloud-providers/azure-runtime.ts";
import { loadAzureNetworkDefaults } from "../_shared/azure-network-settings.ts";
import { AwsConfigError, provisionAwsLab } from "../_shared/cloud-providers/aws-provision.ts";
import { checkConnectivity } from "../_shared/connectivity-check.ts";
import { enforceBudget } from "../_shared/budget-policy.ts";


const SOURCE = "provision-lab";



/** Get Azure access token using Service Principal */
async function getAzureToken(tenantId: string, clientId: string, clientSecret: string): Promise<string> {
  const res = await fetch(
    `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: "https://management.azure.com/.default",
      }),
    }
  );

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Azure auth failed [${res.status}]: ${body}`);
  }

  const data = await res.json();
  return data.access_token;
}

/** Ordered fallback VM sizes used when the requested SKU has no capacity in a region */
const SIZE_FALLBACKS = [
  "Standard_B2s",
  "Standard_B2ms",
  "Standard_D2s_v3",
  "Standard_D2s_v5",
  "Standard_D2as_v5",
  "Standard_B2as_v2",
];


/** Create an Azure VM */

async function createAzureVM(
  token: string,
  subscriptionId: string,
  resourceGroup: string,
  vmName: string,
  options: {
    region: string;
    vmSize: string;
    osImage: string;
    /** Optional Compute Image Gallery image version ARM id (overrides the marketplace image). */
    galleryImageId?: string | null;
    adminUsername: string;
    adminPassword: string;
    subnetId: string;
    identity?: { type: "SystemAssigned" } | { type: "UserAssigned"; userAssignedIdentities: Record<string, unknown> };
  }
): Promise<{ vmId: string; privateIp: string }> {
  const apiVersion = "2024-03-01";
  const nicName = `${vmName}-nic`;

  // 1. Create NIC
  const nicRes = await fetch(
    `https://management.azure.com/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Network/networkInterfaces/${nicName}?api-version=${apiVersion}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        location: options.region,
        properties: {
          ipConfigurations: [
            {
              name: "ipconfig1",
              properties: {
                subnet: { id: options.subnetId },
                privateIPAllocationMethod: "Dynamic",
              },
            },
          ],
        },
        tags: { managedBy: "skilllabs", purpose: "lab-vm" },
      }),
    }
  );

  if (!nicRes.ok) {
    const body = await nicRes.text();
    throw new Error(`Failed to create NIC [${nicRes.status}]: ${body}`);
  }

  const nicData = await nicRes.json();
  const nicId = nicData.id;

  // Wait for NIC provisioning
  await new Promise((resolve) => setTimeout(resolve, 5000));

  // 2. Determine OS image reference (custom gallery image wins over marketplace)
  const isWindows = options.osImage.toLowerCase().includes("windows");
  const imageReference = options.galleryImageId
    ? { id: options.galleryImageId }
    : isWindows
    ? {
        publisher: "MicrosoftWindowsServer",
        offer: "WindowsServer",
        sku: "2022-datacenter-azure-edition",
        version: "latest",
      }
    : {
        publisher: "Canonical",
        offer: "0001-com-ubuntu-server-jammy",
        sku: "22_04-lts-gen2",
        version: "latest",
      };

  // 3. Create VM
  const vmPayload: Record<string, unknown> = {
    location: options.region,
    properties: {
      hardwareProfile: { vmSize: options.vmSize },
      storageProfile: {
        imageReference,
        osDisk: {
          createOption: "FromImage",
          managedDisk: { storageAccountType: "Standard_LRS" },
          deleteOption: "Delete",
        },
      },
      osProfile: {
        computerName: vmName.substring(0, 15),
        adminUsername: options.adminUsername,
        adminPassword: options.adminPassword,
        ...(isWindows
          ? { windowsConfiguration: { enableAutomaticUpdates: false, provisionVMAgent: true } }
          : { linuxConfiguration: { disablePasswordAuthentication: false } }),
      },
      networkProfile: {
        networkInterfaces: [{ id: nicId, properties: { primary: true, deleteOption: "Delete" } }],
      },
      diagnosticsProfile: {
        bootDiagnostics: { enabled: false },
      },
    },
    tags: { managedBy: "skilllabs", purpose: "lab-vm" },
  };
  if (options.identity) vmPayload.identity = options.identity;

  // Try the requested size, then fall back to similar sizes when Azure reports
  // SkuNotAvailable / capacity restrictions in this region.
  const candidateSizes = [
    options.vmSize,
    ...SIZE_FALLBACKS.filter((s) => s !== options.vmSize),
  ];

  let vmRes: Response | null = null;
  let lastBody = "";
  let quotaBody = "";
  const attempts: string[] = [];
  let usedSize = options.vmSize;

  for (const size of candidateSizes) {
    (vmPayload.properties as Record<string, unknown>).hardwareProfile = { vmSize: size };
    const res = await fetch(
      `https://management.azure.com/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Compute/virtualMachines/${vmName}?api-version=${apiVersion}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(vmPayload),
      }
    );

    if (res.ok) {
      vmRes = res;
      usedSize = size;
      break;
    }

    lastBody = await res.text();
    const isQuota = /exceeding approved.*Cores quota|QuotaExceeded|OperationNotAllowed.*quota/i.test(lastBody);
    const isCapacity = /SkuNotAvailable|Capacity Restrictions|NotAvailableForSubscription|AllocationFailed|ZonalAllocationFailed/i.test(lastBody);
    if (isQuota && !quotaBody) quotaBody = lastBody;
    attempts.push(`${size}: ${isQuota ? "no quota" : isCapacity ? "unavailable in region" : "error"}`);
    if (!isQuota && !isCapacity) {
      throw new Error(`Failed to create VM [${res.status}]: ${lastBody}`);
    }
    console.warn(
      `VM size ${size} ${isQuota ? "has no quota" : "unavailable"} in ${options.region}, trying next fallback`,
    );
  }

  if (!vmRes) {
    // Prefer the quota error: it names the family and limit the admin must raise.
    const detail = quotaBody || lastBody;
    throw new Error(
      `Failed to create VM [409]: no usable VM size in region '${options.region}' (tried ${attempts.join("; ")}). Azure error: ${detail}`,
    );
  }


  const vmData = await vmRes.json();
  if (usedSize !== options.vmSize) {
    console.log(`Provisioned ${vmName} with fallback size ${usedSize} instead of ${options.vmSize}`);
  }


  // 4. Get private IP from NIC
  const nicGetRes = await fetch(
    `https://management.azure.com${nicId}?api-version=${apiVersion}`,
    {
      headers: { Authorization: `Bearer ${token}` },
    }
  );
  const nicGetData = await nicGetRes.json();
  const privateIp =
    nicGetData?.properties?.ipConfigurations?.[0]?.properties?.privateIPAddress || "pending";

  return {
    vmId: vmData.id || vmData.name,
    privateIp,
  };
}



Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const correlationId = correlationIdFrom(req);
  const traceHeaders = { ...corsHeaders, ...correlationHeaders(correlationId), "Content-Type": "application/json" };
  let timeline: ProvisioningTimeline | null = null;
  let idem: { key: string; userId: string } | null = null;
  // deno-lint-ignore no-explicit-any -- untyped service client (no generated DB types in the edge runtime)
  let admin: any = null;
  const providerCtx: {
    subscriptionId?: string; resourceGroup?: string; accountName?: string;
    userId?: string; templateId?: string; templateName?: string;
    labName?: string; owner?: string; region?: string; adminUsername?: string; vmName?: string;
  } = {};

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
    const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!SUPABASE_URL) throw new Error("SUPABASE_URL is not configured");
    if (!SUPABASE_SERVICE_ROLE_KEY) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not configured");

    const service = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    admin = service;
    const trace = new ProvisioningTimeline(service, { correlationId });
    timeline = trace;


    const authHeader = req.headers.get("authorization");
    if (!authHeader?.startsWith("Bearer ")) throw new Error("Missing authorization header");

    const supabase = service;

    const token = authHeader.replace("Bearer ", "");
    const { data: { user }, error: userError } = await supabase.auth.getUser(token);
    if (userError || !user) throw new Error("Unauthorized");
    const userId = user.id;

    trace.attach({ userId });

    // --- Lab Grant gate (Policy v1) -----------------------------------------
    // Any active manual Lab Grant unlocks published labs. Runs before the lab
    // template is read and before any idempotency claim.
    await trace.start(SOURCE, "manual-grant-check", "Checking for an active Lab Grant");
    const { data: labGrants, error: labGrantError } = await service
      .from("manual_access_grants")
      .select("id")
      .eq("user_id", userId)
      .eq("active", true)
      .limit(1);
    if (labGrantError) {
      await trace.failed(SOURCE, "manual-grant-check", labGrantError.message);
      return new Response(
        JSON.stringify({
          error: "Could not verify your lab access right now. Please try again.",
          code: "LAB_GRANT_CHECK_FAILED",
          correlation_id: correlationId,
          stage: "manual-grant-check",
        }),
        { status: 403, headers: traceHeaders },
      );
    }
    if (!labGrants || labGrants.length === 0) {
      await trace.failed(SOURCE, "manual-grant-check", "No active Lab Grant");
      return new Response(
        JSON.stringify({
          error: "Lab access denied: no active Lab Grant. After payment, Ops unlocks labs via Admin → Lab Grants.",
          code: "NO_ACTIVE_LAB_GRANT",
          correlation_id: correlationId,
          stage: "manual-grant-check",
        }),
        { status: 403, headers: traceHeaders },
      );
    }
    await trace.success(SOURCE, "manual-grant-check", "Active Lab Grant found (policy v1: any active grant unlocks published labs)");


    const body = await req.json();
    const { lab_template_id } = body;
    if (!lab_template_id) throw new Error("lab_template_id is required");
    trace.attach({ labTemplateId: lab_template_id });

    // --- Assignment guard ----------------------------------------------------
    // Students may only provision labs explicitly assigned to them. This runs
    // before dry-run, idempotency, budget checks and any provisioning work.
    const { data: canAccessLab, error: accessError } = await service.rpc("user_can_access_lab_template", {
      _user_id: userId,
      _lab_template_id: lab_template_id,
    });
    if (accessError) throw new Error(`Access check failed: ${accessError.message}`);
    if (canAccessLab !== true) {
      return new Response(
        JSON.stringify({
          error: "This lab is not assigned to you.",
          setting: "Lab assignment",
          suggestion: "Ask your instructor or platform administrator to assign this lab to your account.",
        }),
        { status: 403, headers: traceHeaders },
      );
    }

    // --- Provider binding gate ----------------------------------------------
    // Once an admin has created a provider binding for this template, the
    // binding is the contract: a blocked binding stops the launch here with a
    // structured checklist instead of a raw cloud error mid-provisioning.
    // Templates without a binding keep the legacy preflight path.
    const bindingGate = await vmBindingLaunchGate(service, lab_template_id);
    if (bindingGate.blocked && bindingGate.readiness) {
      const readiness = bindingGate.readiness;
      await trace.failed(SOURCE, "binding-gate", "VM lab provider binding is not ready", {
        provider: readiness.provider,
        blockers: readiness.blockers.map((b) => b.field),
      });
      return new Response(
        JSON.stringify({
          error: `This lab's ${readiness.provider.toUpperCase()} provider binding is incomplete, so it cannot be launched yet.`,
          code: "VM_BINDING_BLOCKED",
          setting: "Lab Management → Provider Binding",
          suggestion: "An administrator must complete the provider binding for this lab template.",
          lab_template_id,
          provider: readiness.provider,
          blockers: readiness.blockers,
          warnings: readiness.warnings,
          missing_fields: readiness.blockers.map((b) => b.field),
          correlation_id: correlationId,
        }),
        { status: 409, headers: traceHeaders },
      );
    }

    // --- Dry run ------------------------------------------------------------
    // Validate subscription state, subnet discovery/creation and Azure network
    // permissions without creating any resource or DB row.
    if (body.dry_run === true) {
      const { data: dryTemplate } = await supabase
        .from("lab_templates").select("*").eq("id", lab_template_id).maybeSingle();
      if (!dryTemplate) throw new Error(`Lab template not found: ${lab_template_id}`);
      if (dryTemplate.provider && dryTemplate.provider !== "azure") {
        return new Response(
          JSON.stringify({
            error: `Dry-run provisioning is currently available for Azure templates only (this template uses ${dryTemplate.provider}).`,
            correlation_id: correlationId,
          }),
          { status: 400, headers: traceHeaders },
        );
      }
      await trace.start(SOURCE, "dry-run", "Validating Azure provisioning prerequisites (no resources created)");
      try {
        const runtime = await resolveAzureRuntime(supabase, dryTemplate.provider_account_id);
        const defaults = await loadAzureNetworkDefaults(service);
        const report = await dryRunAzureProvisioning(service, runtime, defaults);
        const gaps = vmProvisioningGaps(runtime);
        if (gaps.length) {
          report.ok = false;
          for (const gap of gaps) {
            report.blockers.push({
              field: gap.field,
              message: `${gap.label} is not configured on resource provider "${runtime.displayName}".`,
              suggestion: "Complete this field under Admin → Resource Providers.",
            });
          }
          report.summary = `Dry run found ${report.blockers.length} blocking issue(s) — provisioning would fail.`;
        }
        if (report.ok) {
          await trace.success(SOURCE, "dry-run", report.summary, {
            subnet_id: report.subnet?.subnetId,
            subnet_source: report.subnet?.source,
            reuse_reason: report.subnet?.reuseReason,
            dry_run: true,
          });
        } else {
          await trace.failed(SOURCE, "dry-run", report.summary, {
            blockers: report.blockers,
            dry_run: true,
          });
        }
        await recordAudit(service, {
          actorId: userId, action: "lab.dry_run", entityType: "lab_template",
          entityId: dryTemplate.id, entityLabel: dryTemplate.name,
          outcome: report.ok ? "success" : "failed", correlationId, message: report.summary,
          changes: { subnet_id: report.subnet?.subnetId ?? null, blockers: report.blockers },
        });
        return new Response(
          JSON.stringify({ dry_run: true, correlation_id: correlationId, report }),
          { status: 200, headers: traceHeaders },
        );
      } catch (e) {
        const message = e instanceof Error ? e.message : "Dry run failed";
        await trace.failed(SOURCE, "dry-run", message, { dry_run: true });
        return new Response(
          JSON.stringify({
            dry_run: true, error: message, correlation_id: correlationId,
            setting: e instanceof ProviderConfigError ? e.setting : "Resource Providers",
            suggestion: e instanceof ProviderConfigError ? e.suggestion : undefined,
          }),
          { status: 400, headers: traceHeaders },
        );
      }
    }


    // --- Idempotency -------------------------------------------------------
    // 1. Explicit key (header `Idempotency-Key` or body `idempotency_key`):
    //    replays return the original response instead of provisioning again.
    const idemKey = idempotencyKeyFrom(req, body);
    const claim = await claimIdempotency(supabase, {
      key: idemKey,
      userId,
      action: "provision-lab",
      correlationId,
    });

    if (claim.outcome === "replay") {
      await trace.skipped(SOURCE, "idempotency", "Duplicate request replayed from stored result", { key: idemKey });
      return new Response(JSON.stringify({ ...claim.response, idempotent_replay: true }), {
        status: 200,
        headers: traceHeaders,
      });
    }
    if (claim.outcome === "in_progress") {
      await trace.skipped(SOURCE, "idempotency", "Duplicate request ignored while the first one is still running", { key: idemKey });
      return new Response(
        JSON.stringify({
          error: "A provisioning request with this idempotency key is already in progress.",
          correlation_id: claim.correlationId ?? correlationId,
          idempotent_replay: true,
        }),
        { status: 409, headers: traceHeaders },
      );
    }
    idem = { key: idemKey, userId };

    // 2. Key-independent guard: one in-flight VM per user per lab template, so
    //    a double click with two different keys still cannot create two VMs.
    const inFlight = await findInFlightVm(supabase, { userId, labTemplateId: lab_template_id });
    if (inFlight) {
      const reuse = {
        vm_id: inFlight.id,
        azure_vm_id: inFlight.azure_vm_id,
        private_ip: inFlight.private_ip,
        status: inFlight.status,
        reused_existing: true,
        correlation_id: correlationId,
      };
      trace.attach({ vmId: inFlight.id });
      await trace.skipped(SOURCE, "idempotency", "Existing VM for this lab reused instead of creating a duplicate", {
        vm_id: inFlight.id,
        status: inFlight.status,
      });
      await completeIdempotency(supabase, { key: idemKey, userId, action: "provision-lab", response: reuse });
      idem = null;
      return new Response(JSON.stringify(reuse), { status: 200, headers: traceHeaders });
    }

    // Budget cap check
    const { data: budgetSetting } = await supabase
      .from("platform_settings")
      .select("value")
      .eq("key", "budget_cap")
      .maybeSingle();

    if (budgetSetting?.value) {
      const budget = budgetSetting.value as { enabled: boolean; period: string; amount: number };
      if (budget.enabled && budget.amount > 0) {
        const VM_COST_PER_HOUR: Record<string, number> = {
          "Standard_B2s": 0.0416, "Standard_B2ms": 0.0832, "Standard_B4ms": 0.166,
          "Standard_D2s_v3": 0.096, "Standard_D2as_v5": 0.077, "Standard_E2s_v3": 0.126,
        };

        // Calculate current spend in the budget period
        const now = new Date();
        const periodStart = budget.period === "daily"
          ? new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString()
          : new Date(now.getFullYear(), now.getMonth(), 1).toISOString();

        const { data: periodVMs } = await supabase
          .from("virtual_machines")
          .select("vm_size, created_at, status")
          .gte("created_at", periodStart);

        if (periodVMs) {
          let totalSpend = 0;
          for (const vm of periodVMs) {
            const hours = Math.max(0.5, (now.getTime() - new Date(vm.created_at).getTime()) / 3600000);
            const rate = VM_COST_PER_HOUR[vm.vm_size] || 0.05;
            totalSpend += hours * rate;
          }

          const pct = (totalSpend / budget.amount) * 100;

          // Send budget threshold notifications to all admins
          if (pct >= 80) {
            const { data: adminRoles } = await supabase
              .from("user_roles")
              .select("user_id")
              .eq("role", "admin");

            if (adminRoles && adminRoles.length > 0) {
              const thresholdKey = pct >= 100 ? "100" : "80";
              const title = pct >= 100
                ? `🚨 ${budget.period} budget limit reached`
                : `⚠️ ${budget.period} budget at ${Math.round(pct)}%`;
              const message = pct >= 100
                ? `Estimated ${budget.period} spend is $${totalSpend.toFixed(2)}, exceeding the $${budget.amount} cap. New lab launches are paused.`
                : `Estimated ${budget.period} spend is $${totalSpend.toFixed(2)} of $${budget.amount} (${Math.round(pct)}%). Consider reviewing active resources.`;

              // Deduplicate: only notify once per threshold per period
              const dedupeTag = `budget_${thresholdKey}_${budget.period}_${periodStart}`;
              for (const admin of adminRoles) {
                const { data: existing } = await supabase
                  .from("notifications")
                  .select("id")
                  .eq("user_id", admin.user_id)
                  .eq("type", dedupeTag)
                  .maybeSingle();

                if (!existing) {
                  await supabase.from("notifications").insert({
                    user_id: admin.user_id,
                    title,
                    message,
                    type: dedupeTag,
                  });
                }
              }
            }
          }

          if (totalSpend >= budget.amount) {
            throw new Error(
              `Budget cap reached: estimated ${budget.period} spend is $${totalSpend.toFixed(2)} (limit: $${budget.amount}). ` +
              "New lab launches are paused. Contact your administrator to increase the budget or clean up resources."
            );
          }
        }
      }
    }

    await trace.success(SOURCE, "budget-check", "Budget cap check passed");

    // Fetch lab template
    const { data: template, error: templateError } = await supabase
      .from("lab_templates")
      .select("*")
      .eq("id", lab_template_id)
      .maybeSingle();

    if (templateError || !template) {
      throw new Error(`Lab template not found: ${templateError?.message || lab_template_id}`);
    }

    // Trace labels: every timeline event + log line carries who launched what,
    // where — so a failed launch is traceable without joining tables.
    trace.attach({
      labels: {
        lab_name: template.name,
        owner: user.email ?? userId,
        owner_id: userId,
        region: normalizeAzureRegion(template.region) || template.region,
        vm_size: template.vm_size,
      },
    });
    providerCtx.labName = template.name;
    providerCtx.owner = user.email ?? userId;

    // --- Provider-aware budget policy --------------------------------------
    // Separate from the legacy global budget_cap above: caps can differ per
    // cloud, and a block here is audited so admins can see why a launch failed.
    const budgetBlock = await enforceBudget(supabase, {
      provider: template.provider,
      actorId: userId,
      actorEmail: user.email ?? null,
      entityType: "lab_template",
      entityId: template.id,
      entityLabel: template.name,
    });
    if (budgetBlock) {
      await trace.failed(SOURCE, "budget-policy", budgetBlock.message, { limit: budgetBlock.limit });
      return new Response(
        JSON.stringify({
          error: budgetBlock.message,
          code: "BUDGET_BLOCKED",
          limit: budgetBlock.limit,
          used_percent: budgetBlock.usedPercent,
          remaining: budgetBlock.remaining,
          blockers: budgetBlock.blockers,
        }),
        { status: 402, headers: traceHeaders },
      );
    }


    // --- Resource Provider ------------------------------------------------
    // Every lab template must resolve to an active account in the Resource
    // Providers registry (explicit selection or the provider default).
    // Without one we refuse to provision — no ambient/legacy credentials exist.
    if (template.provider === "aws") {
      providerCtx.userId = userId;
      providerCtx.templateId = template.id;
      providerCtx.templateName = template.name;
      try {
        const awsResult = await provisionAwsLab({
          supabase: service,
          trace,
          userId,
          userEmail: user.email ?? null,
          template,
          correlationId,
        });
        providerCtx.region = awsResult.region;
        providerCtx.vmName = awsResult.instance_id;

        const result = { ...awsResult, correlation_id: correlationId };
        await completeIdempotency(service, { key: idem.key, userId, action: "provision-lab", response: result });
        idem = null;

        await recordAudit(service, {
          actorId: userId, action: "lab.launch", entityType: "lab_template",
          entityId: template.id, entityLabel: template.name, outcome: "success", correlationId,
          changes: {
            vm_id: awsResult.vm_id, provider: "aws", region: awsResult.region,
            instance_id: awsResult.instance_id, subnet_id: awsResult.subnet_id,
            security_group_id: awsResult.security_group_id,
          },
          message: `Launched AWS lab instance ${awsResult.instance_id}`,
        });

        return new Response(JSON.stringify(result), { status: 200, headers: traceHeaders });
      } catch (e) {
        const message = e instanceof Error ? e.message : "AWS provisioning failed";
        const setting = e instanceof AwsConfigError ? e.setting : "Resource Providers";
        const suggestion = e instanceof AwsConfigError ? e.suggestion : undefined;
        await trace.failed(SOURCE, "aws-provisioning", message, { setting });
        if (idem) {
          await releaseIdempotency(service, { key: idem.key, userId, action: "provision-lab" });
          idem = null;
        }
        await recordAudit(service, {
          actorId: userId, action: "lab.launch", entityType: "lab_template",
          entityId: template.id, entityLabel: template.name, outcome: "failed",
          correlationId, message, changes: { provider: "aws" },
        });
        return new Response(
          JSON.stringify({
            error: message,
            provider: "aws",
            phase: e instanceof AwsConfigError ? "configuration" : "aws-provisioning",
            setting,
            suggestion,
            missing_fields: e instanceof AwsConfigError ? e.fields : undefined,
            lab_name: template.name,
            owner: user.email ?? userId,
            correlation_id: correlationId,
          }),
          { status: 400, headers: traceHeaders },
        );
      }
    }

    if (template.provider && template.provider !== "azure") {
      return new Response(
        JSON.stringify({
          error: `Lab VM provisioning currently supports Azure and AWS resource providers only (template is set to ${template.provider}).`,
          setting: "Lab template → Resource provider",
          correlation_id: correlationId,
        }),
        { status: 400, headers: traceHeaders },
      );
    }


    await trace.start(SOURCE, "resource-provider", "Resolving resource provider account for this lab");
    const networkDefaults = await loadAzureNetworkDefaults(service);
    let azure: AzureRuntime;
    let subnetResolution: SubnetResolution | null = null;
    try {
      azure = await resolveAzureRuntime(supabase, template.provider_account_id);
    } catch (e) {
      const message = e instanceof Error ? e.message : "Resource provider not configured";
      const setting = e instanceof ProviderConfigError ? e.setting : "Resource Providers";
      const suggestion = e instanceof ProviderConfigError ? e.suggestion : undefined;
      await trace.failed(SOURCE, "resource-provider", message, { setting });
      await notifyConfigIssue(service, {
        provider: "azure", code: "ResourceProviderNotConfigured", setting, message, suggestion,
        context: "lab provisioning",
      });
      return new Response(
        JSON.stringify({
          error: message, setting, suggestion, missing_fields: [],
          correlation_id: correlationId, stage: "resource-provider",
        }),
        { status: 400, headers: traceHeaders },
      );
    }
    providerCtx.subscriptionId = azure.subscriptionId;
    providerCtx.resourceGroup = azure.resourceGroup;
    providerCtx.accountName = azure.displayName;
    providerCtx.userId = userId;
    providerCtx.templateId = template.id;
    providerCtx.templateName = template.name;
    providerCtx.adminUsername = azure.adminUsername;
    trace.attach({
      labels: {
        resource_group: azure.resourceGroup,
        admin_username: azure.adminUsername,
        provider_account: azure.displayName,
      },
    });
    await trace.success(SOURCE, "resource-provider", `Using resource provider "${azure.displayName}"`, {
      account_id: azure.accountId,
      subscription_id: azure.subscriptionId,
      resource_group: azure.resourceGroup,
      subnet_id: azure.subnetId,
    });


    // Preflight (strict): the subscription must exist AND be Enabled before any
    // ARM write (resource group, subnet, NIC, VM) is attempted.
    await trace.start(SOURCE, "preflight", "Validating Azure subscription state and service principal access");
    const preflight = await verifyAzureSubscription({
      tenantId: azure.tenantId,
      clientId: azure.clientId,
      clientSecret: azure.clientSecret,
      subscriptionId: azure.subscriptionId,
      accountName: azure.displayName,
    });
    if (!preflight.ok) {
      console.error("provision-lab preflight failed:", JSON.stringify(preflight));
      await trace.failed(SOURCE, "preflight", preflight.message, {
        code: preflight.code,
        setting: preflight.setting,
        step: preflight.step,
        subscription_id: azure.subscriptionId,
        provider_account: azure.displayName,
        subscription_state: (preflight.details as Record<string, unknown> | undefined)?.state ?? null,
      });
      if (preflight.setting) {
        await notifyConfigIssue(service, {
          provider: "azure",
          code: preflight.code ?? "PreflightFailed",
          setting: preflight.setting,
          message: preflight.message,
          suggestion: preflight.suggestion,
          context: "lab provisioning preflight",
        });
      }
      return new Response(
        JSON.stringify({
          correlation_id: correlationId,
          error: preflight.message,
          code: preflight.code,
          setting: preflight.setting,
          suggestion: preflight.suggestion,
          details: preflight.details,
          provider_account: azure.displayName,
          subscription_id: azure.subscriptionId,
          stage: `preflight:${preflight.step}`,
        }),
        { status: 400, headers: traceHeaders },
      );
    }
    await trace.success(SOURCE, "preflight", `Azure subscription is Enabled and reachable — ${preflight.message}`, {
      subscription_id: azure.subscriptionId,
      subscription_state: (preflight.details as Record<string, unknown> | undefined)?.state ?? "Enabled",
      provider_account: azure.displayName,
    });

    // --- Network: resource group, idempotent subnet, NSG/route validation ----
    try {
      const regionHint = azure.defaultRegion || "eastus";
      await trace.start(SOURCE, "resource-group", "Verifying the Azure resource group");
      const rgResult = await ensureAzureResourceGroup(service, azure, regionHint, networkDefaults);
      await trace.success(
        SOURCE,
        "resource-group",
        rgResult.created
          ? `Created resource group "${rgResult.resourceGroup}" in ${regionHint}`
          : `Resource group "${rgResult.resourceGroup}" exists`,
        { resource_group: rgResult.resourceGroup, created: rgResult.created },
      );

      await trace.start(SOURCE, "subnet-resolve", "Resolving a network subnet for this lab VM");
      subnetResolution = await ensureAzureSubnet(service, azure, regionHint, networkDefaults);
      await trace.success(
        SOURCE,
        "subnet-resolve",
        subnetResolution.reuseReason,
        {
          subnet_id: subnetResolution.subnetId,
          source: subnetResolution.source,
          created: subnetResolution.created,
          reuse_reason: subnetResolution.reuseReason,
          vnet_id: subnetResolution.vnetId,
          resource_group: subnetResolution.resourceGroup,
          region: subnetResolution.region,
          started_at: subnetResolution.startedAt,
          resolved_at: subnetResolution.resolvedAt,
          tags: subnetResolution.tags,
          triggered_by: user.email ?? userId,
          vnet_cidr: networkDefaults.vnetCidr,
          subnet_cidr: networkDefaults.subnetCidr,
        },
      );

      // Network existence + region preflight: Azure otherwise fails NIC creation
      // with an opaque InvalidResourceReference. Block early with a clear cause.
      await trace.start(SOURCE, "network-validate", "Verifying the VNet/subnet exists in the lab region");
      const netCheck = await validateAzureNetwork(azure, networkDefaults, {
        region: regionHint,
        subnetId: subnetResolution.subnetId,
      });
      if (!netCheck.ok) {
        const blocker = netCheck.issues[0];
        const message = `Azure network settings are invalid: ${netCheck.issues.map((i) => i.message).join(" ")}`;
        await trace.failed(SOURCE, "network-validate", message, {
          subnet_id: subnetResolution.subnetId,
          vnet_id: netCheck.vnetId,
          vnet_region: netCheck.vnetRegion,
          region: netCheck.region,
          issues: netCheck.issues,
        });
        await notifyConfigIssue(service, {
          provider: "azure",
          code: blocker.code,
          setting: blocker.setting,
          message,
          suggestion: blocker.suggestion,
          context: "lab provisioning network preflight",
        });
        return new Response(
          JSON.stringify({
            error: message,
            code: blocker.code,
            setting: blocker.setting,
            suggestion: netCheck.issues.map((i) => i.suggestion).join(" "),
            issues: netCheck.issues,
            details: {
              subnet_id: subnetResolution.subnetId,
              vnet_id: netCheck.vnetId,
              vnet_region: netCheck.vnetRegion,
              lab_region: netCheck.region,
            },
            correlation_id: correlationId,
            stage: "network-validate",
          }),
          { status: 400, headers: traceHeaders },
        );
      }
      await trace.success(
        SOURCE,
        "network-validate",
        netCheck.summary,
        {
          subnet_id: netCheck.subnetId, vnet_id: netCheck.vnetId, vnet_region: netCheck.vnetRegion,
          address_prefix: netCheck.addressPrefix, warnings: netCheck.warnings, checked_at: netCheck.checkedAt,
        },
      );

      // Subnet connectivity policy: a deny-all NSG or a blackholed default route
      // produces an unreachable lab VM, so block before creating anything.
      await trace.start(SOURCE, "subnet-policy", "Checking subnet NSG and route table for lab connectivity");
      const policy = await checkSubnetNetworkPolicy(azure, subnetResolution.subnetId);
      if (!policy.ok) {
        const message = `Subnet ${subnetResolution.subnetId.split("/").pop()} does not meet lab connectivity requirements: ${
          policy.issues.map((i) => i.message).join(" ")
        }`;
        await trace.failed(SOURCE, "subnet-policy", message, {
          subnet_id: policy.subnetId, nsg_id: policy.nsgId, route_table_id: policy.routeTableId,
          issues: policy.issues,
        });
        return new Response(
          JSON.stringify({
            error: message,
            setting: `Resource Providers → ${azure.displayName} → Subnet ID`,
            suggestion: policy.issues.map((i) => i.suggestion).join(" "),
            issues: policy.issues,
            details: { subnet_id: policy.subnetId, nsg_id: policy.nsgId, route_table_id: policy.routeTableId },
            correlation_id: correlationId,
            stage: "subnet-policy",
          }),
          { status: 400, headers: traceHeaders },
        );
      }
      await trace.success(
        SOURCE,
        "subnet-policy",
        policy.warnings.length ? `Subnet usable — ${policy.warnings.join(" ")}` : "Subnet NSG and routing allow lab connectivity",
        {
          subnet_id: policy.subnetId, nsg_id: policy.nsgId, route_table_id: policy.routeTableId,
          address_prefix: policy.addressPrefix, warnings: policy.warnings, checked_at: policy.checkedAt,
        },
      );

      assertVmProvisioningReady(azure);
    } catch (e) {
      const message = e instanceof Error ? e.message : "Azure network setup failed";
      const setting = e instanceof ProviderConfigError ? e.setting : `Resource Providers → ${azure.displayName}`;
      const suggestion = e instanceof ProviderConfigError ? e.suggestion : undefined;
      await trace.failed(SOURCE, "subnet-resolve", message, { setting });
      await notifyConfigIssue(service, {
        provider: "azure", code: "ResourceProviderNotConfigured", setting, message, suggestion,
        context: "lab provisioning network setup",
      });
      return new Response(
        JSON.stringify({
          error: message, setting, suggestion,
          missing_fields: vmProvisioningGaps(azure).map((g) => g.field),
          correlation_id: correlationId, stage: "network-setup",
        }),
        { status: 400, headers: traceHeaders },
      );
    }


    // Credential freshness: an expired Key Vault secret or a deleted managed
    // identity must fail here with an actionable message, not mid-deployment.
    await trace.start(SOURCE, "credential-check", "Validating VM credentials");
    const credentials = await validateAzureCredentials(azure);
    if (!credentials.ok) {
      const blocking = credentials.issues.filter((i) => i.severity === "error");
      const message = `Resource provider "${azure.displayName}" has outdated credentials: ${
        blocking.map((i) => i.message).join(" ")
      }`;
      await trace.failed(SOURCE, "credential-check", message, { issues: credentials.issues });
      await recordAudit(service, {
        actorId: userId, action: "lab.launch", entityType: "lab_template",
        entityId: template.id, entityLabel: template.name, outcome: "blocked",
        correlationId, message, changes: { issues: blocking, auth_mode: credentials.authMode },
      });
      return new Response(
        JSON.stringify({
          error: message,
          setting: `Resource Providers → ${azure.displayName}`,
          suggestion: "Open Admin → Resource Providers, run \"Validate credentials\" and rotate the secret.",
          missing_fields: blocking.map((i) => i.field),
          issues: credentials.issues,
          correlation_id: correlationId,
          stage: "credential-check",
        }),
        { status: 400, headers: traceHeaders },
      );
    }
    await trace.success(
      SOURCE,
      "credential-check",
      credentials.issues.length
        ? `Credentials usable — ${credentials.issues.map((i) => i.message).join(" ")}`
        : `Credentials valid (${credentials.authMode})`,
      credentials.details,
    );

    // Determine region mapping
    const regionMap: Record<string, string> = {
      "East US": "eastus",
      "West US": "westus2",
      "Central India": "centralindia",
      "West Europe": "westeurope",
      "Southeast Asia": "southeastasia",
    };
    const azureRegion =
      regionMap[template.region] ||
      normalizeAzureRegion(template.region) ||
      azure.defaultRegion ||
      "eastus";


    // Generate unique VM name
    const vmName = `lab-${template.id.substring(0, 8)}-${Date.now().toString(36)}`;
    providerCtx.vmName = vmName;
    providerCtx.region = azureRegion;
    trace.attach({ labels: { vm_name: vmName, region: azureRegion } });

    // 1. Register VM in database as provisioning
    const { data: vmRecord, error: vmInsertError } = await supabase
      .from("virtual_machines")
      .insert({
        user_id: userId,
        lab_template_id: template.id,
        provider_account_id: azure.accountId,
        region: template.region === "All Regions" ? "East US" : template.region,
        vm_size: template.vm_size,
        status: "provisioning",
        expires_at: new Date(Date.now() + template.duration * 60 * 1000).toISOString(),
      })
      .select()
      .single();

    if (vmInsertError) throw new Error(`Failed to register VM: ${vmInsertError.message}`);
    trace.attach({ vmId: vmRecord.id });
    await trace.success(SOURCE, "vm-record", "Lab VM registered and queued for provisioning", {
      vm_name: vmName,
      region: azureRegion,
      vm_size: template.vm_size,
    });

    // 2. Get Azure auth token
    await trace.start(SOURCE, "azure-auth", "Authenticating with Azure");
    const azureToken = await getAzureToken(azure.tenantId, azure.clientId, azure.clientSecret);
    // Admin credential: stored password, Key Vault secret, or an ephemeral
    // password when the account uses managed identity for VM access.
    const vmAdminPassword = await resolveVmAdminPassword(azure);
    await trace.success(SOURCE, "azure-auth", "Azure service principal authenticated");

    // 3. Create Azure VM
    let vmResult: { vmId: string; privateIp: string };
    await trace.start(SOURCE, "vm-create", `Creating Azure VM ${vmName}`);
    try {
      vmResult = await createAzureVM(azureToken, azure.subscriptionId, azure.resourceGroup, vmName, {
        region: azureRegion,
        vmSize: template.vm_size,
        osImage: template.os_image,
        galleryImageId: (template as { gallery_image_id?: string | null }).gallery_image_id ?? null,
        adminUsername: azure.adminUsername,
        adminPassword: vmAdminPassword,
        subnetId: azure.subnetId,
        identity: azure.authMode === "managed_identity"
          ? (azure.managedIdentityId
            ? { type: "UserAssigned" as const, userAssignedIdentities: { [azure.managedIdentityId]: {} } }
            : { type: "SystemAssigned" as const })
          : undefined,
      });
    } catch (azureError) {
      // Update DB record to failed
      await supabase
        .from("virtual_machines")
        .update({ status: "failed" })
        .eq("id", vmRecord.id);
      await trace.failed(
        SOURCE,
        "vm-create",
        azureError instanceof Error ? mapAzureError(azureError.message) : "Azure VM creation failed",
      );
      throw azureError;
    }
    await trace.success(SOURCE, "vm-create", "Azure VM created, waiting for it to boot", {
      azure_vm_id: vmResult.vmId,
      private_ip: vmResult.privateIp,
      subnet_id: azure.subnetId,
    });

    // 3b. Optional post-provisioning connectivity probe (SSH/RDP).
    if (networkDefaults.connectivityCheckEnabled) {
      await trace.start(SOURCE, "connectivity-check", "Checking remote access port reachability");
      const probe = await checkConnectivity(
        vmResult.privateIp,
        template.os_image,
        networkDefaults.connectivityCheckTimeoutMs,
      );
      const label = `${probe.protocol.toUpperCase()} ${probe.host ?? "-"}:${probe.port}`;
      if (!probe.attempted) {
        await trace.skipped(SOURCE, "connectivity-check", `Skipped — ${probe.error}`, probe);
      } else if (probe.reachable) {
        await trace.success(SOURCE, "connectivity-check", `${label} reachable in ${probe.latency_ms}ms`, probe);
      } else {
        await trace.failed(
          SOURCE,
          "connectivity-check",
          `${label} not reachable yet (${probe.error}). The VM may still be booting.`,
          probe,
        );
      }
    } else {
      await trace.skipped(SOURCE, "connectivity-check", "Connectivity check disabled in platform settings");
    }

    // 4. Update VM record with Azure details
    await supabase
      .from("virtual_machines")
      .update({
        azure_vm_id: vmResult.vmId,
        private_ip: vmResult.privateIp,
        status: "provisioning",
      })
      .eq("id", vmRecord.id);

    // 5. Return immediately — client will poll virtual_machines table for status
    // NOTE: Polling Azure for "running" is intentionally NOT done here.
    // The client polls the `check-vm-status` edge function (single source of truth),
    // which calls Azure on demand, updates the row, and recognizes running/failed/deallocated/stopped.
    // The `cleanup-idle-labs` cron also reconciles any VM stuck in 'provisioning' >10 minutes.

    const result = {
      vm_id: vmRecord.id,
      azure_vm_id: vmResult.vmId,
      private_ip: vmResult.privateIp,
      status: "provisioning",
      vm_name: vmName,
      subnet_id: azure.subnetId,
      subnet_source: subnetResolution?.source ?? "configured",
      correlation_id: correlationId,
    };

    await completeIdempotency(supabase, { key: idem.key, userId, action: "provision-lab", response: result });
    idem = null;

    await recordAudit(supabase, {
      actorId: userId, action: "lab.launch", entityType: "lab_template",
      entityId: template.id, entityLabel: template.name, outcome: "success",
      correlationId,
      changes: { vm_id: vmRecord.id, region: azureRegion, provider_account: azure.displayName, subnet_id: azure.subnetId },
      message: `Launched lab VM ${vmName}`,
    });

    return new Response(JSON.stringify(result), { status: 200, headers: traceHeaders });
  } catch (error: unknown) {
    console.error(`provision-lab error [${correlationId}]:`, error);
    const rawMessage = error instanceof Error ? error.message : "Unknown error";
    const failurePhase = azureFailurePhase(rawMessage);
    const userMessage = mapAzureError(rawMessage);

    const issue = detectConfigIssue(rawMessage, {
      subscriptionId: providerCtx.subscriptionId,
      resourceGroup: providerCtx.resourceGroup,
      accountName: providerCtx.accountName,
    });

    // A failed attempt must not block a genuine retry with the same key.
    if (admin && idem) {
      await releaseIdempotency(admin, { key: idem.key, userId: idem.userId, action: "provision-lab" });
    }

    if (admin) {
      await recordAudit(admin, {
        actorId: providerCtx.userId ?? null, action: "lab.launch", entityType: "lab_template",
        entityId: providerCtx.templateId ?? null, entityLabel: providerCtx.templateName ?? null,
        outcome: "failed", correlationId, message: userMessage,
        changes: { azure_error: rawMessage.slice(0, 500), code: issue?.code ?? null, phase: failurePhase },
      });
    }

    if (timeline) await timeline.failed(SOURCE, "provisioning", userMessage, { azure_error: rawMessage, code: issue?.code, phase: failurePhase });


    if (admin && issue?.setting) {
      await notifyConfigIssue(admin, {
        provider: "azure",
        code: issue.code ?? "ProvisioningConfigError",
        setting: issue.setting,
        message: userMessage,
        suggestion: issue.suggestion,
        context: "lab provisioning",
      });
    }

    const contextBits = [
      providerCtx.labName ? `lab "${providerCtx.labName}"` : null,
      providerCtx.owner ? `user ${providerCtx.owner}` : null,
      providerCtx.region ? `region ${providerCtx.region}` : null,
      providerCtx.resourceGroup ? `resource group ${providerCtx.resourceGroup}` : null,
      providerCtx.adminUsername ? `admin user ${providerCtx.adminUsername}` : null,
    ].filter(Boolean).join(", ");
    const detailedMessage = contextBits ? `${userMessage} (${contextBits})` : userMessage;

    return new Response(
      JSON.stringify({
        error: detailedMessage,
        phase: failurePhase,

        lab_name: providerCtx.labName ?? null,
        owner: providerCtx.owner ?? null,
        region: providerCtx.region ?? null,
        resource_group: providerCtx.resourceGroup ?? null,
        admin_username: providerCtx.adminUsername ?? null,
        vm_name: providerCtx.vmName ?? null,
        azure_error: rawMessage,
        setting: issue?.setting,
        suggestion: issue?.suggestion,
        correlation_id: correlationId,
      }),
      { status: 400, headers: traceHeaders },
    );
  }
});
