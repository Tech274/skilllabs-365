// Live TCP / health probes for AWS lab networking.
//
// The static checks in aws-network-guard.ts read AWS metadata (routes, NACLs,
// security-group rules). This module complements them with *real* connections:
//
//  * gateway probes  — TCP dial the Guacamole gateway host on its HTTPS/HTTP
//    ports, proving the gateway itself is up and reachable right now.
//  * lab-port probes — TCP dial a running lab instance on each protocol port
//    (RDP/SSH/VNC) exactly as the gateway would, so a security group or NACL
//    that only *looks* correct is caught.
//
// Probes are best-effort and never throw: an unreachable target is a result,
// not an error.
import type { LabPortRule } from "./aws-network-guard.ts";

export interface TcpProbe {
  id: string;
  label: string;
  host: string;
  port: number;
  reachable: boolean;
  latency_ms: number | null;
  error: string | null;
  /** What the probe proves (or fails to prove) about the lab path. */
  meaning: string;
}

export interface ProbeReport {
  ran_at: string;
  gateway_host: string | null;
  target_host: string | null;
  probes: TcpProbe[];
  gateway_up: boolean;
  /** True when every lab-port probe answered. Null when there was no target. */
  lab_ports_open: boolean | null;
  summary: string;
}

const DEFAULT_TIMEOUT_MS = 4000;

/** TCP connect with a hard timeout. Never throws. */
export async function tcpProbe(
  host: string,
  port: number,
  opts: { id: string; label: string; meaning: string; timeoutMs?: number },
): Promise<TcpProbe> {
  const started = Date.now();
  const base = { id: opts.id, label: opts.label, host, port, meaning: opts.meaning };
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const conn = await Promise.race([
      Deno.connect({ hostname: host, port, transport: "tcp" }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`No answer within ${timeoutMs}ms`)), timeoutMs)
      ),
    ]);
    try { conn.close(); } catch { /* already closed */ }
    return { ...base, reachable: true, latency_ms: Date.now() - started, error: null };
  } catch (e) {
    return {
      ...base,
      reachable: false,
      latency_ms: Date.now() - started,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Read the configured Guacamole gateway host + port from platform settings. */
export async function gatewayEndpoint(
  // deno-lint-ignore no-explicit-any -- service client
  admin: any,
): Promise<{ host: string; port: number; url: string } | null> {
  const { data } = await admin
    .from("platform_settings")
    .select("value")
    .eq("key", "guacamole_gateway")
    .maybeSingle();

  const value = (data?.value ?? {}) as Record<string, unknown>;
  const raw = String(value.public_base_url || value.url || Deno.env.get("GUACAMOLE_URL") || "").trim();
  if (!raw) return null;
  try {
    const url = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
    const port = url.port ? Number(url.port) : url.protocol === "http:" ? 80 : 443;
    return { host: url.hostname, port, url: url.origin };
  } catch {
    return null;
  }
}

/**
 * Run the live probe suite for a lab network.
 *
 * `targetHost` is the lab instance address (public IP preferred). When it is
 * absent — e.g. during preflight, before anything is provisioned — only the
 * gateway probes run and `lab_ports_open` stays null.
 */
export async function runLabProbes(opts: {
  // deno-lint-ignore no-explicit-any -- service client
  admin: any;
  ports: LabPortRule[];
  targetHost?: string | null;
  timeoutMs?: number;
}): Promise<ProbeReport> {
  const { admin, ports, targetHost } = opts;
  const gateway = await gatewayEndpoint(admin);
  const probes: TcpProbe[] = [];

  if (gateway) {
    probes.push(
      await tcpProbe(gateway.host, gateway.port, {
        id: "gateway",
        label: `Guacamole gateway ${gateway.host}:${gateway.port}`,
        meaning: "The gateway that brokers every lab session must answer before a session can start.",
        timeoutMs: opts.timeoutMs,
      }),
    );
  } else {
    probes.push({
      id: "gateway",
      label: "Guacamole gateway",
      host: "—",
      port: 0,
      reachable: false,
      latency_ms: null,
      error: "No gateway URL configured",
      meaning: "Set the public gateway URL in Settings → Gateway so sessions can be brokered.",
    });
  }

  let labPortsOpen: boolean | null = null;
  if (targetHost && targetHost !== "pending") {
    labPortsOpen = true;
    for (const rule of ports) {
      const probe = await tcpProbe(targetHost, rule.port, {
        id: `lab-${rule.port}`,
        label: `${rule.label} ${rule.protocol}/${rule.port} on ${targetHost}`,
        meaning: `The gateway opens ${rule.label} to the lab on ${rule.protocol}/${rule.port}.`,
        timeoutMs: opts.timeoutMs,
      });
      probes.push(probe);
      if (!probe.reachable) labPortsOpen = false;
    }
  }

  const gatewayUp = probes.find((p) => p.id === "gateway")?.reachable ?? false;
  const blocked = probes.filter((p) => !p.reachable).map((p) => p.label);

  return {
    ran_at: new Date().toISOString(),
    gateway_host: gateway?.host ?? null,
    target_host: targetHost ?? null,
    probes,
    gateway_up: gatewayUp,
    lab_ports_open: labPortsOpen,
    summary: blocked.length
      ? `No answer from: ${blocked.join(", ")}.`
      : labPortsOpen === null
      ? "Gateway answered. Lab port probes run once the instance has an address."
      : "Gateway and every lab protocol port answered.",
  };
}
