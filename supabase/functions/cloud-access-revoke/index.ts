/**
 * Event-driven revocation for cloud access sessions.
 *
 * Callers:
 *  - pg_cron (every minute) with { mode: "sweep" } — expires overdue sessions even
 *    if the browser never came back.
 *  - lab lifecycle jobs with { mode: "vm_stopped", user_id, provider } — revokes the
 *    learner's cloud credentials the moment their lab VM stops.
 *  - admins/webhooks with { mode: "session", session_id } or { mode: "user", user_id }.
 *
 * Auth: service-role key, the shared cron secret, or a platform admin JWT.
 */

import { corsHeadersFor, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.4";
import { revokeAccessSession, type AccessSessionRow, type RevokeReason } from "../_shared/cloud-access-revoke.ts";
import { reasonForMode } from "../_shared/revocation-paths.ts";

const ACTIVE = ["created", "active"];

function admin() {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

async function authorize(req: Request): Promise<{ ok: true; actorId: string | null } | Response> {
  const cronSecret = Deno.env.get("CRON_SHARED_SECRET");
  const headerSecret = req.headers.get("x-cron-secret");
  if (cronSecret && headerSecret && headerSecret === cronSecret) return { ok: true, actorId: null };

  const authHeader = req.headers.get("authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) return errorResponse("Unauthorized", 401);
  if (token === Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) return { ok: true, actorId: null };

  const client = admin();
  const { data, error } = await client.auth.getUser(token);
  if (error || !data?.user) return errorResponse("Unauthorized", 401);
  const { data: isAdmin } = await client.rpc("is_platform_admin", { _user_id: data.user.id });
  if (!isAdmin) return errorResponse("Forbidden: admin only", 403);
  return { ok: true, actorId: data.user.id };
}

Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const auth = await authorize(req);
    if (auth instanceof Response) return auth;

    let body: Record<string, unknown> = {};
    try { body = await req.json(); } catch { /* cron may post empty */ }

    const mode = String(body.mode || "sweep");
    const client = admin();
    const nowIso = new Date().toISOString();

    let query = client
      .from("access_sessions")
      .select("id,user_id,template_id,provider,status,expires_at,provider_session_ref,scope")
      .in("status", ACTIVE);
    let reason: RevokeReason = "sweeper";

    if (mode === "sweep") {
      query = query.lte("expires_at", nowIso);
      reason = "timer_expired";
    } else if (mode === "session") {
      const id = String(body.session_id || "");
      if (!id) return errorResponse("session_id required", 400);
      query = query.eq("id", id);
      reason = (body.reason as RevokeReason) ?? "webhook";
    } else if (mode === "user") {
      const uid = String(body.user_id || "");
      if (!uid) return errorResponse("user_id required", 400);
      query = query.eq("user_id", uid);
      if (body.provider) query = query.eq("provider", String(body.provider));
      reason = (body.reason as RevokeReason) ?? "webhook";
    } else if (mode === "deprovision") {
      // Full user deprovision: kill every live cloud grant this learner holds.
      const uid = String(body.user_id || "");
      if (!uid) return errorResponse("user_id required", 400);
      query = query.eq("user_id", uid);
      reason = reasonForMode("deprovision");
    } else if (mode === "vm_stopped") {
      const uid = String(body.user_id || "");
      if (!uid) return errorResponse("user_id required", 400);
      query = query.eq("user_id", uid);
      if (body.provider) query = query.eq("provider", String(body.provider));
      reason = "vm_stopped";
    } else {
      return errorResponse(`Unknown mode: ${mode}`, 400);
    }

    const { data: rows, error } = await query;
    if (error) return errorResponse(error.message, 500);

    const results = [];
    for (const row of (rows ?? []) as AccessSessionRow[]) {
      results.push(await revokeAccessSession(client, row, {
        reason,
        actorId: auth.actorId,
        actorType: auth.actorId ? "user" : mode === "sweep" ? "cron" : "system",
        message: body.message ? String(body.message) : null,
      }));
    }

    return jsonResponse({
      mode,
      reason,
      revoked: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    });
  } catch (err) {
    console.error("cloud-access-revoke error:", err);
    return errorResponse(err instanceof Error ? err.message : "Unknown error", 500);
  }
});
