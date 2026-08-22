import { corsHeadersFor } from "../_shared/auth.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { correlationHeaders, correlationIdFrom, ProvisioningTimeline } from "../_shared/provisioning-audit.ts";
import { claimIdempotency, completeIdempotency, idempotencyKeyFrom, releaseIdempotency } from "../_shared/idempotency.ts";
import { resolveAzureRuntime } from "../_shared/cloud-providers/azure-runtime.ts";
import { azureFailurePhase, azureFailurePhaseLabel } from "../_shared/vm-state.ts";
import { checkConnectivity } from "../_shared/connectivity-check.ts";
import { azureStatusToVmStatus } from "../_shared/vm-state.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import { getAzureToken } from "../_shared/azure-preflight.ts";
import {
  awsStateToVmStatus, describeInstance, normalizeAwsRegion, resolveAwsRuntime,
} from "../_shared/cloud-providers/aws-runtime.ts";
import { preflightProvider } from "../_shared/provider-preflight.ts";

const SOURCE = "guacamole-proxy";

/**
 * `virtual_machines.status` goes stale when a provisioning poll is missed, so a
 * booted VM keeps reporting "provisioning" and connect attempts fail with a
 * retryable compute error forever. Ask the cloud provider for the live state
 * (and current addresses) and persist it before deciding to reject the connect.
 */
// deno-lint-ignore no-explicit-any
async function reconcileVmState(vm: any): Promise<{ status: string; private_ip: string | null; public_ip: string | null } | null> {
  const cloudId: string | null = vm?.azure_vm_id ?? null;
  if (!cloudId) return null;
  try {
    const admin = serviceClient();
    let next: { status: string; private_ip: string | null; public_ip: string | null } | null = null;

    if (vm.provider === "aws") {
      const runtime = await resolveAwsRuntime(admin, vm.provider_account_id);
      const region = normalizeAwsRegion(vm.region) || runtime.region;
      const instance = await describeInstance(runtime, cloudId, region);
      next = instance
        ? {
          status: awsStateToVmStatus(instance.state),
          private_ip: instance.privateIp ?? vm.private_ip ?? null,
          public_ip: instance.publicIp ?? vm.public_ip ?? null,
        }
        : { status: "terminated", private_ip: vm.private_ip ?? null, public_ip: vm.public_ip ?? null };
    } else {
      const azure = await resolveAzureRuntime(admin, vm.provider_account_id);
      const token = await getAzureToken(azure.tenantId, azure.clientId, azure.clientSecret);
      const vmName = cloudId.split("/").pop()!;
      const base = `https://management.azure.com/subscriptions/${azure.subscriptionId}/resourceGroups/${azure.resourceGroup}/providers`;
      const ivRes = await fetch(`${base}/Microsoft.Compute/virtualMachines/${vmName}/instanceView?api-version=2024-03-01`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!ivRes.ok) return null;
      const mapped = azureStatusToVmStatus((await ivRes.json()).statuses || []);
      let privateIp = vm.private_ip ?? null;
      if (mapped === "running") {
        const nicRes = await fetch(`${base}/Microsoft.Network/networkInterfaces/${vmName}-nic?api-version=2024-03-01`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (nicRes.ok) {
          const nic = await nicRes.json();
          privateIp = nic?.properties?.ipConfigurations?.[0]?.properties?.privateIPAddress || privateIp;
        }
      }
      next = { status: mapped ?? String(vm.status ?? "provisioning"), private_ip: privateIp, public_ip: vm.public_ip ?? null };
    }

    if (!next) return null;
    if (next.status !== vm.status || next.private_ip !== vm.private_ip || next.public_ip !== vm.public_ip) {
      await admin.from("virtual_machines").update({
        status: next.status, private_ip: next.private_ip, public_ip: next.public_ip,
      }).eq("id", vm.id);
    }
    return next;
  } catch (e) {
    console.error(`[guacamole-proxy][reconcile] ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}


/** Protocol configured on the VM's lab template ("ssh" or "rdp"). */
// deno-lint-ignore no-explicit-any
function labTemplateProtocol(vm: any): "ssh" | "rdp" {
  const tpl = Array.isArray(vm?.lab_templates) ? vm.lab_templates[0] : vm?.lab_templates;
  return String(tpl?.protocol ?? "").toUpperCase() === "SSH" ? "ssh" : "rdp";
}



interface GuacConnection {
  name: string;
  protocol: string;
  hostname: string;
  port: string;
  username?: string;
  password?: string;
  parameters?: Record<string, string>;
}

function buildGuacBaseCandidates(rawUrl: string): string[] {
  const withoutHash = rawUrl.split("#")[0] || "";
  const withoutQuery = withoutHash.split("?")[0] || "";
  let normalized = withoutQuery.trim().replace(/\/+$/, "");
  if (normalized.endsWith("/api")) normalized = normalized.slice(0, -4);
  const guacamoleSuffix = "/guacamole";
  const candidates = [normalized];
  if (normalized.endsWith(guacamoleSuffix)) candidates.push(normalized.slice(0, -guacamoleSuffix.length));
  else candidates.push(`${normalized}${guacamoleSuffix}`);
  return [...new Set(candidates.filter(Boolean))];
}

async function getGuacToken(guacUrl: string, username: string, password: string): Promise<{ token: string; baseUrl: string }> {
  const candidates = buildGuacBaseCandidates(guacUrl);
  for (const baseUrl of candidates) {
    const res = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`,
    });
    if (res.status === 404) { await res.text(); continue; }
    if (!res.ok) throw new Error(`Guacamole auth failed [${res.status}]: ${await res.text()}`);
    const data = await res.json();
    if (!data?.authToken) throw new Error("Guacamole auth response missing authToken");
    return { token: data.authToken, baseUrl };
  }
  throw new Error(`Guacamole API not found. Tried: ${candidates.join(", ")}.`);
}

async function deleteGuacToken(guacBaseUrl: string, token: string): Promise<void> {
  try {
    await fetch(`${guacBaseUrl}/api/tokens/${token}`, { method: "DELETE" });
  } catch (e) { console.warn("Failed to revoke admin guac token:", e); }
}

async function createGuacConnection(guacBaseUrl: string, token: string, dataSource: string, conn: GuacConnection): Promise<string> {
  const payload: Record<string, unknown> = {
    parentIdentifier: "ROOT",
    name: conn.name,
    protocol: conn.protocol.toLowerCase(),
    parameters: {
      hostname: conn.hostname,
      port: conn.port,
      "ignore-cert": "true",
      security: "any",
      ...(conn.username && { username: conn.username }),
      ...(conn.password && { password: conn.password }),
      ...(conn.parameters || {}),
    },
    attributes: { "max-connections": "2", "max-connections-per-user": "1" },
  };
  const res = await fetch(`${guacBaseUrl}/api/session/data/${dataSource}/connections?token=${token}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Failed to create Guacamole connection [${res.status}]: ${await res.text()}`);
  return (await res.json()).identifier;
}

async function deleteGuacConnection(guacBaseUrl: string, token: string, dataSource: string, connectionId: string): Promise<void> {
  const res = await fetch(`${guacBaseUrl}/api/session/data/${dataSource}/connections/${connectionId}?token=${token}`, { method: "DELETE" });
  if (!res.ok && res.status !== 404) console.error(`Failed to delete connection ${connectionId}: ${await res.text()}`);
}

async function createScopedGuacUser(
  guacBaseUrl: string, adminToken: string, dataSource: string,
  username: string, password: string, connectionId: string
): Promise<void> {
  // Create user
  const userRes = await fetch(`${guacBaseUrl}/api/session/data/${dataSource}/users?token=${adminToken}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password, attributes: { disabled: "", expired: "", "valid-from": "", "valid-until": "", "access-window-start": "", "access-window-end": "", "timezone": null } }),
  });
  if (!userRes.ok) throw new Error(`Failed to create scoped guac user [${userRes.status}]: ${await userRes.text()}`);

  // Grant READ permission on the connection
  const permRes = await fetch(`${guacBaseUrl}/api/session/data/${dataSource}/users/${encodeURIComponent(username)}/permissions?token=${adminToken}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify([{ op: "add", path: `/connectionPermissions/${connectionId}`, value: "READ" }]),
  });
  if (!permRes.ok) throw new Error(`Failed to grant connection permission [${permRes.status}]: ${await permRes.text()}`);
}

async function deleteScopedGuacUser(guacBaseUrl: string, adminToken: string, dataSource: string, username: string): Promise<void> {
  const res = await fetch(`${guacBaseUrl}/api/session/data/${dataSource}/users/${encodeURIComponent(username)}?token=${adminToken}`, { method: "DELETE" });
  if (!res.ok && res.status !== 404) console.error(`Failed to delete user ${username}: ${await res.text()}`);
}

/**
 * Rotate a scoped user's password as an administrator.
 * The `/users/{name}/password` endpoint is self-service only (it validates
 * oldPassword and returns PERMISSION_DENIED for admin tokens), so we update the
 * full user object instead. If the user no longer exists, it is recreated and
 * re-granted READ on the connection.
 */
async function rotateScopedGuacPassword(
  guacBaseUrl: string, adminToken: string, dataSource: string,
  username: string, newPassword: string, connectionId: string,
): Promise<void> {
  const getRes = await fetch(
    `${guacBaseUrl}/api/session/data/${dataSource}/users/${encodeURIComponent(username)}?token=${adminToken}`,
  );
  if (getRes.ok) {
    const existing = await getRes.json();
    const putRes = await fetch(
      `${guacBaseUrl}/api/session/data/${dataSource}/users/${encodeURIComponent(username)}?token=${adminToken}`,
      {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...existing, username, password: newPassword }),
      },
    );
    if (putRes.ok) return;
    console.warn(`Admin password update failed [${putRes.status}]: ${await putRes.text()} — recreating scoped user`);
    await deleteScopedGuacUser(guacBaseUrl, adminToken, dataSource, username);
  } else {
    await getRes.text();
  }

  await createScopedGuacUser(guacBaseUrl, adminToken, dataSource, username, newPassword, connectionId);
}


async function getDataSource(guacBaseUrl: string, token: string): Promise<string> {
  const listRes = await fetch(`${guacBaseUrl}/api/session/data?token=${token}`);
  if (listRes.ok) {
    const raw = await listRes.json();
    const sources: string[] = Array.isArray(raw) ? raw : Object.keys(raw || {});
    return sources.find((s) => s === "postgresql") || sources[0] || "postgresql";
  }
  await listRes.text();
  if (listRes.status !== 404) throw new Error(`Failed to get data sources [${listRes.status}]`);
  for (const source of ["postgresql", "mysql", "postgresql-shared"]) {
    const check = await fetch(`${guacBaseUrl}/api/session/data/${source}/connections?token=${token}`);
    await check.text();
    if (check.status !== 404) return source;
  }
  throw new Error(`Failed to resolve Guacamole data source at ${guacBaseUrl}`);
}

function randomSuffix(len = 12): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, len);
}

/**
 * Admin-configurable public gateway (HTTPS endpoint or reverse proxy) used to
 * build browser-facing URLs. Falls back to the internal Guacamole base URL.
 */
// deno-lint-ignore no-explicit-any
async function loadGatewaySettings(supabase: any): Promise<{ public_base_url?: string; force_https?: boolean }> {
  try {
    const { data } = await supabase
      .from("platform_settings").select("value").eq("key", "guacamole_gateway").maybeSingle();
    return (data?.value ?? {}) as { public_base_url?: string; force_https?: boolean };
  } catch {
    return {};
  }
}

/** Rejects unusable public hostnames (e.g. an IPv4 glued in front of a domain). */
function isUsablePublicBase(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    if (isIp) return true;
    if (/^\d{1,3}(\.\d{1,3}){3}\./.test(host)) return false;
    return host.includes(".") || host === "localhost";
  } catch {
    return false;
  }
}

function publicBaseFor(internalBase: string, gw: { public_base_url?: string; force_https?: boolean }): string {
  const configured = (gw.public_base_url ?? "").trim();
  let base = internalBase;
  if (configured && isUsablePublicBase(configured)) {
    base = configured.replace(/\/+$/, "");
    // Keep the /guacamole context path if the operator omitted it but the internal base has it.
    if (internalBase.endsWith("/guacamole") && !base.endsWith("/guacamole")) base = `${base}/guacamole`;
  } else if (configured) {
    console.warn(`[guacamole-proxy] Ignoring invalid public gateway URL: ${configured}`);
  }
  if (gw.force_https && base !== internalBase) base = base.replace(/^http:\/\//i, "https://");
  return base;
}




/** Record a Guacamole session lifecycle event (start/reconnect/idle/stop). */
// deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
async function logSessionEvent(supabase: any, sessionId: string, eventType: string, data: Record<string, unknown> = {}) {
  try {
    await supabase.from("session_events").insert({
      session_id: sessionId,
      event_type: eventType,
      event_data: data,
    });
  } catch (e) {
    console.error("session event log failed:", e instanceof Error ? e.message : e);
  }
}

/** RFC1918 / link-local addresses are unreachable from the edge runtime. */
function isPrivateAddress(host: string): boolean {
  return /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
}

/**
 * Retire every active session pointing at a VM that can no longer be reached,
 * and leave an auditable trail (disconnect reason + session event) so the RDP
 * screen can explain exactly why the previous session was not reused.
 */
// deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
async function retireStaleSessions(supabase: any, vmId: string, reason: string, detail: Record<string, unknown>) {
  const endedAt = new Date().toISOString();
  const { data: stale } = await supabase
    .from("sessions").select("id").eq("vm_id", vmId).eq("status", "active");
  await supabase.from("sessions")
    .update({ status: "ended", ended_at: endedAt, disconnect_reason: reason })
    .eq("vm_id", vmId).eq("status", "active");
  for (const s of stale ?? []) {
    await logSessionEvent(supabase, s.id, "session_end", { reason, ended_at: endedAt, ...detail });
  }
  return (stale ?? []).length;
}


Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const GUACAMOLE_URL = Deno.env.get("GUACAMOLE_URL");
  const GUACAMOLE_ADMIN_USERNAME = Deno.env.get("GUACAMOLE_ADMIN_USERNAME");
  const GUACAMOLE_ADMIN_PASSWORD = Deno.env.get("GUACAMOLE_ADMIN_PASSWORD");
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  let guacBaseUrl: string | undefined;
  let adminToken: string | undefined;

  try {
    if (!GUACAMOLE_URL || !GUACAMOLE_ADMIN_USERNAME || !GUACAMOLE_ADMIN_PASSWORD || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error("Missing required server configuration");
    }

    const authHeader = req.headers.get("authorization");
    if (!authHeader) throw new Error("Missing authorization header");

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const jwtToken = authHeader.replace("Bearer ", "");
    const { data: { user }, error: userError } = await supabase.auth.getUser(jwtToken);
    if (userError || !user) throw new Error("Unauthorized");

    const body = await req.json();
    const { action } = body;
    const correlationId = correlationIdFrom(req);
    const traceHeaders = { ...corsHeaders, ...correlationHeaders(correlationId), "Content-Type": "application/json" };
    const timeline = new ProvisioningTimeline(supabase, { correlationId, userId: user.id });
    let pendingClaim: { key: string; action: string } | null = null;

    try {

    const isAdmin = async () => {
      const { data } = await supabase.rpc("is_platform_admin", { _user_id: user.id });
      return !!data;
    };

    // Authenticate admin to Guacamole (server-side only)
    const auth = await getGuacToken(GUACAMOLE_URL, GUACAMOLE_ADMIN_USERNAME, GUACAMOLE_ADMIN_PASSWORD);
    adminToken = auth.token;
    guacBaseUrl = auth.baseUrl;
    const dataSource = await getDataSource(guacBaseUrl, adminToken);
    const gatewaySettings = await loadGatewaySettings(supabase);
    const publicBase = publicBaseFor(guacBaseUrl, gatewaySettings);

    // Log the resolved gateway for every session request so gateway/DNS/mixed-content errors are traceable.
    const configuredPublicUrl = (gatewaySettings.public_base_url ?? "").trim();
    const originOf = (u: string) => { try { return new URL(u).origin; } catch { return "invalid-url"; } };
    const gatewayLog = {
      action,
      correlation_id: correlationId,
      user: user.email ?? user.id,
      internal_base: guacBaseUrl,
      internal_origin: originOf(guacBaseUrl),
      configured_public_base_url: configuredPublicUrl || null,
      configured_public_origin: configuredPublicUrl ? originOf(configuredPublicUrl) : null,
      configured_valid: configuredPublicUrl ? isUsablePublicBase(configuredPublicUrl) : null,
      force_https: !!gatewaySettings.force_https,
      resolved_public_base: publicBase,
      resolved_public_origin: originOf(publicBase),
      resolved_scheme: publicBase.startsWith("https://") ? "https" : "http",
    };
    console.log(`[guacamole-proxy][gateway] ${JSON.stringify(gatewayLog)}`);
    timeline.attach({ labels: { gateway_origin: gatewayLog.resolved_public_origin, gateway_scheme: gatewayLog.resolved_scheme } });


    if (action === "create-session") {
      const { vm_id } = body;
      if (!vm_id) throw new Error("vm_id is required");

      timeline.attach({ vmId: vm_id });
      await timeline.start(SOURCE, "guacamole-connect", "Preparing remote desktop connection");

      const { data: vm, error: vmError } = await supabase
        .from("virtual_machines")
        .select("*, lab_templates(name, protocol, clipboard_enabled, file_transfer_enabled)")
        .eq("id", vm_id).maybeSingle();
      if (vmError || !vm) throw new Error(`VM not found: ${vmError?.message || vm_id}`);
      timeline.attach({
        labels: {
          lab_name: (vm.lab_templates as { name?: string } | null)?.name ?? null,
          owner: user.email ?? vm.user_id,
          region: vm.region ?? null,
          vm_name: vm.azure_vm_id ?? null,
        },
      });

      // Credential preflight: verify the Resource Provider backing this lab has
      // every required field *before* any cloud call, so a misconfigured
      // account fails with an actionable message instead of ProviderConfigError.
      const vmProviderKey = String(vm.provider ?? "azure");
      const preflight = await preflightProvider(supabase, vmProviderKey, vm.provider_account_id ?? null);
      if (!preflight.ok) {
        const why = `${preflight.message} ${preflight.suggestion}`.trim();
        await timeline.failed(SOURCE, "provider-preflight", why, {
          provider: vmProviderKey,
          account_id: preflight.account_id,
          account_name: preflight.account_name,
          missing_fields: preflight.missing_fields,
        });
        return new Response(
          JSON.stringify({
            error: why,
            code: "ResourceProviderNotConfigured",
            provider: vmProviderKey,
            provider_account: preflight.account_name,
            missing_fields: preflight.missing_fields,
            setting: preflight.setting,
            suggestion: preflight.suggestion,
          }),
          { status: 400, headers: { ...corsHeaders, ...correlationHeaders(correlationId), "Content-Type": "application/json" } },
        );
      }
      await timeline.success(SOURCE, "provider-preflight", preflight.message, {
        provider: vmProviderKey, account_name: preflight.account_name,
      });

      // AWS instances live outside the gateway's VPC, so the public IP is the
      // only reachable address; Azure labs stay on the private network.
      const isPoweredOn = (v: unknown) => ["running", "ready", "active"].includes(String(v ?? "").toLowerCase());
      let targetHost: string | null = vm.provider === "aws" ? vm.public_ip : vm.private_ip;
      let poweredOn = isPoweredOn(vm.status);

      // Stale DB status (e.g. stuck on "provisioning") would block a VM that is
      // actually up — reconcile with the provider before rejecting.
      if (!poweredOn || !targetHost) {
        const live = await reconcileVmState(vm);
        if (live) {
          vm.status = live.status;
          vm.private_ip = live.private_ip;
          vm.public_ip = live.public_ip;
          targetHost = vm.provider === "aws" ? live.public_ip : live.private_ip;
          poweredOn = isPoweredOn(live.status);
          timeline.attach({ labels: { reconciled_status: live.status } });
        }
      }

      if (!targetHost || !poweredOn) {

        // The VM was stopped/deallocated (or has not booted): any session still
        // marked active points at a dead address, so retire it before failing.
        const retired = await retireStaleSessions(
          supabase,
          vm_id,
          !poweredOn ? "vm_not_running" : "vm_address_missing",
          { vm_status: vm.status ?? null, provider: vm.provider ?? "azure", correlation_id: correlationId },
        );
        const why = !poweredOn
          ? `This lab is currently ${vm.status ?? "not running"}. Start the VM from the Virtual Machines page, wait until it reports running, then connect again.`
          : vm.provider === "aws"
            ? "This AWS instance has no public IP right now (it was likely just restarted). Wait for it to report running, then reconnect."
            : "This VM has no reachable IP address yet. Wait for provisioning to finish and reconnect.";
        await timeline.failed(SOURCE, "guacamole-connect", why, {
          vm_status: vm.status ?? null, retired_sessions: retired, target_host: targetHost,
        });
        throw new Error(why);
      }

      // Reachability precheck: confirm the target port actually answers before
      // building a Guacamole connection, so a dead address fails with an exact
      // reason instead of an opaque "server closed the connection" overlay.
      const wantsSsh = labTemplateProtocol(vm) === "ssh";
      const probePort = wantsSsh ? 22 : 3389;
      if (isPrivateAddress(targetHost)) {
        await timeline.skipped(SOURCE, "reachability-precheck",
          `Skipped — ${targetHost}:${probePort} is a private address only reachable from inside the lab network`,
          { host: targetHost, port: probePort });
      } else {
        const probe = await checkConnectivity(targetHost, wantsSsh ? "linux" : "windows", 5000);
        if (probe.reachable) {
          await timeline.success(SOURCE, "reachability-precheck",
            `${targetHost}:${probePort} answered in ${probe.latency_ms}ms`, { ...probe });
        } else {
          const retired = await retireStaleSessions(supabase, vm_id, "target_unreachable", {
            host: targetHost, port: probePort, error: probe.error ?? null, correlation_id: correlationId,
          });
          const why =
            `The lab address ${targetHost}:${probePort} (${wantsSsh ? "SSH" : "RDP"}) is not reachable from the gateway: ` +
            `${probe.error ?? "connection refused"}. Check that the VM finished booting and that its security group / NSG ` +
            `allows inbound ${probePort} from the Guacamole gateway.`;
          await timeline.failed(SOURCE, "reachability-precheck", why, { ...probe, retired_sessions: retired });
          throw new Error(why);
        }
      }


      if (vm.user_id !== user.id && !(await isAdmin())) {
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      timeline.attach({ labTemplateId: vm.lab_template_id });

      // Idempotency: a second click must reuse the live session instead of
      // creating another Guacamole connection + scoped user for the same VM.
      const sessionKey = idempotencyKeyFrom(req, { ...body, idempotency_key: body.idempotency_key ?? `guac-session:${vm_id}` });
      const claim = await claimIdempotency(supabase, {
        key: sessionKey,
        userId: user.id,
        action: "guac-create-session",
        correlationId,
      });
      pendingClaim = { key: sessionKey, action: "guac-create-session" };
      if (claim.outcome === "replay") {
        pendingClaim = null;
        await timeline.skipped(SOURCE, "guacamole-connect", "Duplicate connect request replayed", { key: sessionKey });
        return new Response(JSON.stringify({ ...claim.response, idempotent_replay: true }), {
          status: 200, headers: traceHeaders,
        });
      }
      if (claim.outcome === "in_progress") {
        pendingClaim = null;
        await timeline.skipped(SOURCE, "guacamole-connect", "Duplicate connect request ignored — one is already running", { key: sessionKey });
        return new Response(
          JSON.stringify({ error: "A connection request for this lab is already in progress.", idempotent_replay: true }),
          { status: 409, headers: traceHeaders },
        );
      }

      // Key-independent guard: reuse any active session for this VM.
      const { data: liveSession } = await supabase
        .from("sessions")
        .select("id, guac_connection_id, guac_username")
        .eq("vm_id", vm_id)
        .eq("user_id", user.id)
        .eq("status", "active")
        .order("started_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (liveSession?.guac_connection_id && liveSession.guac_username) {
        const rotated = randomSuffix(32);
        let rotateOk = true;
        try {
          await rotateScopedGuacPassword(
            guacBaseUrl, adminToken, dataSource,
            liveSession.guac_username, rotated, liveSession.guac_connection_id,
          );
        } catch (e) {
          rotateOk = false;
          console.warn("Scoped password rotation failed, will create a fresh session:", e);
        }
        if (rotateOk) {

          const scoped = await getGuacToken(GUACAMOLE_URL, liveSession.guac_username, rotated);
          const reusedClientId = btoa(`${liveSession.guac_connection_id}\0c\0${dataSource}`);
          const reused = {
            session_id: liveSession.id,
            iframe_url: `${publicBase}/#/client/${encodeURIComponent(reusedClientId)}?token=${scoped.token}`,
            gateway_base: publicBase,
            protocol: (labTemplateProtocol(vm) === "ssh" ? "SSH" : "RDP"),
            vm_ip: targetHost,
            reused_existing: true,
            correlation_id: correlationId,
          };
          timeline.attach({ sessionId: liveSession.id });
          await timeline.skipped(SOURCE, "guacamole-connect", "Reconnected to the existing session instead of creating a duplicate", {
            session_id: liveSession.id,
          });
          
          const { data: prev } = await supabase
            .from("sessions").select("reconnects").eq("id", liveSession.id).maybeSingle();
          await supabase.from("sessions")
            .update({ reconnects: (prev?.reconnects ?? 0) + 1, last_activity_at: new Date().toISOString() })
            .eq("id", liveSession.id);
          await logSessionEvent(supabase, liveSession.id, "reconnect", {
            reason: "duplicate_connect", vm_id, correlation_id: correlationId,
          });
          await completeIdempotency(supabase, { key: sessionKey, userId: user.id, action: "guac-create-session", response: reused });
          pendingClaim = null;
          return new Response(JSON.stringify(reused), { status: 200, headers: traceHeaders });
        }
      }

      const labTemplate = Array.isArray(vm.lab_templates) ? vm.lab_templates[0] : vm.lab_templates;
      const protocol = labTemplate?.protocol?.toUpperCase() === "SSH" ? "ssh" : "rdp";
      const port = protocol === "ssh" ? "22" : "3389";

      const connParams: Record<string, string> = {};
      if (protocol === "rdp") {
        connParams["width"] = "1920";
        connParams["height"] = "1080";
        connParams["dpi"] = "96";
        connParams["resize-method"] = "display-update";
        connParams["enable-wallpaper"] = "false";
        connParams["enable-theming"] = "false";
        connParams["enable-font-smoothing"] = "true";
        connParams["create-drive-path"] = "/tmp/guac-drive";
        const clipOn = !!labTemplate?.clipboard_enabled;
        connParams["disable-copy"] = clipOn ? "false" : "true";
        connParams["disable-paste"] = clipOn ? "false" : "true";
        if (labTemplate?.file_transfer_enabled) connParams["enable-drive"] = "true";
      }

      // VM sign-in credentials: AWS labs bootstrap a per-instance user at launch,
      // Azure labs reuse the Resource Provider admin account.
      let VM_ADMIN_USERNAME: string;
      let VM_ADMIN_PASSWORD: string;
      if (vm.provider === "aws") {
        const { data: labCreds } = await supabase
          .from("vm_access_credentials").select("username, password").eq("vm_id", vm.id).maybeSingle();
        if (!labCreds?.username || !labCreds?.password) {
          throw new Error("This AWS lab has no sign-in credentials recorded. Relaunch the lab to provision them.");
        }
        VM_ADMIN_USERNAME = labCreds.username;
        VM_ADMIN_PASSWORD = labCreds.password;
      } else {
        const vmProvider = await resolveAzureRuntime(supabase, vm.provider_account_id ?? null);
        VM_ADMIN_USERNAME = vmProvider.adminUsername;
        VM_ADMIN_PASSWORD = vmProvider.adminPassword;
      }

      // targetHost was resolved and validated above.


      const connectionName = `session-${vm_id}-${Date.now()}`;
      const connectionId = await createGuacConnection(guacBaseUrl, adminToken, dataSource, {
        name: connectionName, protocol, hostname: targetHost, port,
        username: VM_ADMIN_USERNAME, password: VM_ADMIN_PASSWORD, parameters: connParams,
      });

      // Create a scoped, per-session Guacamole user so the admin token never leaves the server
      const scopedUsername = `s-${user.id.slice(0, 8)}-${randomSuffix(10)}`;
      const scopedPassword = randomSuffix(32);
      try {
        await createScopedGuacUser(guacBaseUrl, adminToken, dataSource, scopedUsername, scopedPassword, connectionId);
      } catch (e) {
        await deleteGuacConnection(guacBaseUrl, adminToken, dataSource, connectionId);
        throw e;
      }

      // Get a scoped token by logging in as the scoped user
      let scopedToken: string;
      try {
        const scopedAuth = await getGuacToken(GUACAMOLE_URL, scopedUsername, scopedPassword);
        scopedToken = scopedAuth.token;
      } catch (e) {
        await deleteScopedGuacUser(guacBaseUrl, adminToken, dataSource, scopedUsername);
        await deleteGuacConnection(guacBaseUrl, adminToken, dataSource, connectionId);
        throw e;
      }

      const clientId = btoa(`${connectionId}\0c\0${dataSource}`);
      const iframeUrl = `${publicBase}/#/client/${encodeURIComponent(clientId)}?token=${scopedToken}`;

      const { data: session, error: sessionError } = await supabase
        .from("sessions")
        .insert({
          user_id: user.id, vm_id: vm.id, region: vm.region,
          status: "active", connection_quality: "good",
          lab_template_id: vm.lab_template_id,
          guac_connection_id: connectionId,
          guac_username: scopedUsername,
        }).select().single();

      if (sessionError) {
        await deleteScopedGuacUser(guacBaseUrl, adminToken, dataSource, scopedUsername);
        await deleteGuacConnection(guacBaseUrl, adminToken, dataSource, connectionId);
        throw new Error(`Failed to create session record: ${sessionError.message}`);
      }

      await supabase.from("virtual_machines").update({ status: "running" }).eq("id", vm_id);
      await logSessionEvent(supabase, session.id, "session_start", {
        protocol: protocol.toUpperCase(), vm_id, region: vm.region, correlation_id: correlationId,
      });

      const created = {
        session_id: session.id,
        iframe_url: iframeUrl,
        protocol: protocol.toUpperCase(),
        vm_ip: targetHost,
        gateway_base: publicBase,
        correlation_id: correlationId,
      };
      timeline.attach({ sessionId: session.id });
      await timeline.success(SOURCE, "guacamole-connect", "Remote desktop connection ready", { protocol: protocol.toUpperCase() });
      await completeIdempotency(supabase, { key: sessionKey, userId: user.id, action: "guac-create-session", response: created });
      pendingClaim = null;

      return new Response(JSON.stringify(created), { status: 200, headers: traceHeaders });
    }

    if (action === "reconnect") {
      const { session_id } = body;
      if (!session_id) throw new Error("session_id is required");

      const { data: sess } = await supabase
        .from("sessions")
        .select("user_id, status, guac_connection_id, guac_username")
        .eq("id", session_id).maybeSingle();
      if (!sess) throw new Error("Session not found");
      if (sess.status !== "active") throw new Error("Session is no longer active");
      if (sess.user_id !== user.id && !(await isAdmin())) {
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (!sess.guac_connection_id || !sess.guac_username) {
        throw new Error("Session has no Guacamole connection metadata");
      }

      // Rotate password and issue a fresh scoped token
      const newPassword = randomSuffix(32);
      await rotateScopedGuacPassword(
        guacBaseUrl, adminToken, dataSource,
        sess.guac_username, newPassword, sess.guac_connection_id,
      );

      const scoped = await getGuacToken(GUACAMOLE_URL, sess.guac_username, newPassword);
      const clientId = btoa(`${sess.guac_connection_id}\0c\0${dataSource}`);
      const iframeUrl = `${publicBase}/#/client/${encodeURIComponent(clientId)}?token=${scoped.token}`;
      const { data: prevSess } = await supabase
        .from("sessions").select("reconnects").eq("id", session_id).maybeSingle();
      await supabase.from("sessions")
        .update({ reconnects: (prevSess?.reconnects ?? 0) + 1, last_activity_at: new Date().toISOString() })
        .eq("id", session_id);
      await logSessionEvent(supabase, session_id, "reconnect", {
        reason: String(body.reason ?? "user_reconnect"), correlation_id: correlationId,
      });

      return new Response(JSON.stringify({ session_id, iframe_url: iframeUrl, gateway_base: publicBase }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (action === "end-session") {
      await timeline.start(SOURCE, "session-end", "Ending session and cleaning up gateway resources");
      const { session_id } = body;
      if (!session_id) throw new Error("session_id is required");

      const { data: sess } = await supabase
        .from("sessions")
        .select("user_id, guac_connection_id, guac_username")
        .eq("id", session_id).maybeSingle();
      if (!sess) throw new Error("Session not found");
      if (sess.user_id !== user.id && !(await isAdmin())) {
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const disconnectReason = String(body.reason ?? "user_ended").slice(0, 120);
      await supabase.from("sessions")
        .update({ ended_at: new Date().toISOString(), status: "completed", disconnect_reason: disconnectReason })
        .eq("id", session_id);
      await logSessionEvent(supabase, session_id, "session_end", {
        reason: disconnectReason, correlation_id: correlationId,
      });

      if (sess.guac_username) await deleteScopedGuacUser(guacBaseUrl, adminToken, dataSource, sess.guac_username);
      if (sess.guac_connection_id) await deleteGuacConnection(guacBaseUrl, adminToken, dataSource, sess.guac_connection_id);

      timeline.attach({ sessionId: session_id });
      await timeline.success(SOURCE, "session-end", "Session ended, Guacamole user and connection removed");

      return new Response(JSON.stringify({ success: true, correlation_id: correlationId }), {
        status: 200, headers: traceHeaders,
      });
    }

    throw new Error(`Unknown action: ${action}`);
    } catch (inner) {
      // A failed attempt must never block the user's retry.
      if (pendingClaim) {
        await releaseIdempotency(supabase, { key: pendingClaim.key, userId: user.id, action: pendingClaim.action });
      }
      await timeline.failed(SOURCE, action === "end-session" ? "session-end" : "guacamole-connect",
        inner instanceof Error ? inner.message : "Guacamole request failed");
      throw inner;
    }
  } catch (error: unknown) {
    console.error("guacamole-proxy error:", error);
    const raw = error instanceof Error ? error.message : "Unknown error";
    const phase = azureFailurePhase(raw);
    const message = raw.startsWith("[") ? raw : `[${azureFailurePhaseLabel(phase)}] ${raw}`;

    // Transient states (VM still provisioning / booting / no address yet /
    // port not answering) are expected right after a launch or start: tell the
    // client to schedule a reconnect instead of surfacing a hard failure.
    const retryable = /provision|creating|pending|starting|booting|queued|not running|no reachable ip|no public ip|not reachable|connection refused|finished booting/i
      .test(raw);
    const retryAfterSeconds = retryable ? 15 : 0;
    const body: Record<string, unknown> = { error: message, phase, retryable };
    if (retryable) {
      body.retry_after_seconds = retryAfterSeconds;
      body.backoff = { initial_seconds: 15, max_seconds: 30, multiplier: 1.5, max_total_seconds: 300 };
    }

    return new Response(JSON.stringify(body), {
      status: 400,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
        ...(retryable ? { "Retry-After": String(retryAfterSeconds) } : {}),
      },
    });


  } finally {
    // Always revoke the admin token after the request completes
    if (guacBaseUrl && adminToken) await deleteGuacToken(guacBaseUrl, adminToken);
  }
});
