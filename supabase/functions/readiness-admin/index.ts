// Admin-only readiness audit + resolve API.
//
// Readiness audit rows contain learner emails and cloud binding details, so
// both listing them and generating downloadable binding artifacts are gated
// server-side on platform-admin role — the client route guard is not enough.
import { corsHeadersFor, requireAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import { evaluateTemplateReadiness, resolveReadinessBlock } from "../_shared/template-readiness.ts";
import { recordAudit, diffRecords } from "../_shared/admin-audit.ts";
import { broadcastReadinessChange, invalidateTemplate } from "../_shared/readiness-cache.ts";

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });

  try {
    const auth = await requireAdmin(req);
    if (auth instanceof Response) return auth;

    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "list");
    const admin = serviceClient();

    if (action === "list") {
      const limit = Math.min(Number(body.limit) || 500, 1000);
      const { data, error } = await admin
        .from("admin_audit_logs")
        .select("id, created_at, action, actor_id, actor_email, entity_id, entity_label, outcome, message, changes")
        .in("action", ["template.readiness_blocked", "template.readiness_resolved", "template.readiness_resolve_failed"])
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) return errorResponse(error.message, 500);
      return jsonResponse({ rows: data ?? [] });
    }

    if (action === "readiness") {
      const templateId = String(body.template_id || "");
      if (!templateId) return errorResponse("template_id is required", 400);
      const readiness = await evaluateTemplateReadiness(admin, templateId);
      if (!readiness) return errorResponse("Template not found", 404);
      return jsonResponse({ readiness });
    }

    if (action === "resolve") {
      const templateId = String(body.template_id || "");
      if (!templateId) return errorResponse("template_id is required", 400);
      const { readiness, notified } = await resolveReadinessBlock(admin, {
        templateId,
        actorId: auth.userId,
        actorEmail: auth.email,
        note: body.note ? String(body.note).slice(0, 500) : null,
      });
      if (!readiness) return errorResponse("Template not found", 404);
      invalidateTemplate(templateId);
      await broadcastReadinessChange(templateId, {
        reason: "resolve",
        ready: readiness.ready,
        blockers: readiness.blockers,
      });
      return jsonResponse({ readiness, notified, resolved: readiness.ready });
    }

    if (action === "artifact_access") {
      // Explicit server-side authorization gate for binding artifact downloads.
      await recordAudit(admin, {
        actorId: auth.userId,
        actorEmail: auth.email,
        action: "binding.artifact_download",
        entityType: "access_template",
        entityId: body.template_id ? String(body.template_id) : null,
        entityLabel: body.artifact ? String(body.artifact) : null,
        message: `Downloaded binding artifact ${body.artifact ?? "(unnamed)"}`,
      });
      return jsonResponse({ allowed: true });
    }

    if (action === "record_binding_change") {
      // Traceability for cloud access method edits: who changed which binding
      // fields on which template, and when.
      const templateId = String(body.template_id || "");
      if (!templateId) return errorResponse("template_id is required", 400);
      const before = (body.before ?? {}) as Record<string, unknown>;
      const after = (body.after ?? {}) as Record<string, unknown>;
      const changes = diffRecords(before, after);
      if (Object.keys(changes).length === 0) return jsonResponse({ recorded: false });

      const { data: tpl } = await admin
        .from("access_templates").select("name, provider").eq("id", templateId).maybeSingle();
      const readiness = await evaluateTemplateReadiness(admin, templateId);

      await recordAudit(admin, {
        actorId: auth.userId,
        actorEmail: auth.email,
        actorType: "user",
        action: "template.binding_updated",
        entityType: "access_template",
        entityId: templateId,
        entityLabel: tpl?.name ?? null,
        outcome: readiness?.ready ? "success" : "blocked",
        changes: {
          provider: tpl?.provider ?? null,
          fields: Object.keys(changes),
          diff: changes,
          blockers_after: readiness?.blockers ?? [],
        },
        message: `Updated ${tpl?.provider ?? "cloud"} access binding fields: ${Object.keys(changes).join(", ")}`,
      });
      // Push the new state to every learner page watching this template so the
      // checklist resolves instantly instead of after the next poll.
      invalidateTemplate(templateId);
      await broadcastReadinessChange(templateId, {
        reason: "binding_updated",
        ready: readiness?.ready ?? false,
        blockers: readiness?.blockers ?? [],
        fields: Object.keys(changes),
      });
      return jsonResponse({ recorded: true, fields: Object.keys(changes), readiness });
    }

    if (action === "binding_timeline") {
      // How the binding fields (and the resulting blockers) changed over time,
      // per template — powers the admin readiness timeline view.
      const limit = Math.min(Number(body.limit) || 500, 1000);
      let query = admin
        .from("admin_audit_logs")
        .select("id, created_at, action, actor_id, actor_email, entity_id, entity_label, outcome, message, changes")
        .in("action", [
          "template.binding_updated",
          "template.readiness_blocked",
          "template.readiness_resolved",
          "template.readiness_resolve_failed",
        ])
        .order("created_at", { ascending: false })
        .limit(limit);
      if (body.template_id) query = query.eq("entity_id", String(body.template_id));
      const { data, error } = await query;
      if (error) return errorResponse(error.message, 500);
      return jsonResponse({ rows: data ?? [] });
    }

    return errorResponse(`Unknown action: ${action}`, 400);
  } catch (e) {
    console.error("readiness-admin error:", e);
    return errorResponse(e instanceof Error ? e.message : "Readiness admin request failed", 500);
  }
});
