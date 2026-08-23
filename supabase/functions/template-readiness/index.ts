// Dedicated learner-facing readiness endpoint.
//
// The student page used to discover configuration gaps only when "Generate
// link" failed. This endpoint answers "can this template mint credentials right
// now?" cheaply and returns structured blockers (e.g. `gcp_access_method`) so
// the UI can render the checklist, poll, and auto-resume a pending request.
import { corsHeadersFor, requireUser, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import { evaluateTemplateReadiness } from "../_shared/template-readiness.ts";
import { GCP_PRINCIPAL_EMAIL_MESSAGE, gcpGrantsUserRole } from "../_shared/gcp-identity.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.4";
import { cacheKey, consumeToken, getCached, setCached, READINESS_CACHE_TTL_MS } from "../_shared/readiness-cache.ts";
import { recordReadinessMetric } from "../_shared/readiness-metrics.ts";

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });

  try {
    const auth = await requireUser(req);
    if (auth instanceof Response) return auth;

    // Monitoring writes go through the service client and are never awaited on
    // the response path.
    const metrics = serviceClient();

    const body = await req.json().catch(() => ({}));
    const templateId = String(body.template_id || "");
    if (!templateId) return errorResponse("template_id is required", 400);

    // Ad-hoc polling guard (per learner + template, in-memory per isolate).
    const key = cacheKey(auth.userId, templateId);
    const verdict = consumeToken(key);
    if (!verdict.allowed) {
      const stale = getCached<Record<string, unknown>>(key);
      void recordReadinessMetric(metrics, stale ? "cache_stale" : "rate_limited", { templateId });
      if (stale) {
        return new Response(JSON.stringify(stale), {
          status: 200,
          headers: { ...cors, "Content-Type": "application/json", "X-Readiness-Cache": "stale", "Retry-After": String(verdict.retryAfter) },
        });
      }
      return new Response(JSON.stringify({ error: "Too many readiness checks. Please wait a moment." }), {
        status: 429,
        headers: { ...cors, "Content-Type": "application/json", "Retry-After": String(verdict.retryAfter) },
      });
    }

    const cached = getCached<Record<string, unknown>>(key);
    if (cached) {
      void recordReadinessMetric(metrics, "cache_hit", {
        templateId,
        provider: typeof cached.provider === "string" ? cached.provider : null,
      });
      return new Response(JSON.stringify(cached), {
        status: 200,
        headers: { ...cors, "Content-Type": "application/json", "X-Readiness-Cache": "hit" },
      });
    }

    const admin = metrics;

    // Entitlement is enforced server-side: readiness leaks binding field names.
    const userClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } },
    );
    const { data: allowed } = await userClient.rpc("user_can_access_template", {
      _user_id: auth.userId,
      _template_id: templateId,
    });
    if (allowed !== true) {
      void recordReadinessMetric(metrics, "forbidden", { templateId });
      return errorResponse("Forbidden: not entitled to this template", 403);
    }

    const readiness = await evaluateTemplateReadiness(admin, templateId);
    if (!readiness) return errorResponse("Template not found", 404);

    // Azure mints a per-learner RBAC assignment, so the Entra object id is
    // part of *this learner's* readiness, not the template's.
    const blockers = [...readiness.blockers];
    if (readiness.provider === "azure") {
      const { data: prof } = await admin
        .from("profiles").select("azure_object_id").eq("user_id", auth.userId).maybeSingle();
      if (!prof?.azure_object_id || !String(prof.azure_object_id).trim()) {
        blockers.unshift({
          field: "azure_object_id",
          message: "Your Azure (Entra ID) object ID is not set. An administrator must add it before Azure access can be issued.",
        });
      }
    }
    // GCP only needs a learner identity when the template grants the learner an
    // IAM role directly; lab_service_account-only templates do not.
    if (
      readiness.provider === "gcp"
      && gcpGrantsUserRole(readiness.effective_config, readiness.account_config)
    ) {
      const { data: prof } = await admin
        .from("profiles").select("gcp_principal_email").eq("user_id", auth.userId).maybeSingle();
      if (!prof?.gcp_principal_email || !String(prof.gcp_principal_email).trim()) {
        blockers.unshift({ field: "gcp_principal_email", message: GCP_PRINCIPAL_EMAIL_MESSAGE });
      }
    }

    const payload = {
      ready: blockers.length === 0,
      provider: readiness.provider,
      template_id: readiness.template_id,
      template_name: readiness.template_name,
      provider_account_linked: readiness.provider_account_linked,
      blockers,
      warnings: readiness.warnings,
      cache_ttl_ms: READINESS_CACHE_TTL_MS,
    };
    setCached(key, payload);
    void recordReadinessMetric(metrics, "cache_miss", { templateId, provider: readiness.provider });
    return jsonResponse(payload);
  } catch (e) {
    console.error("template-readiness error:", e);
    return errorResponse(e instanceof Error ? e.message : "Readiness check failed", 500);
  }
});
