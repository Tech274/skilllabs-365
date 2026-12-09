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
import {
  recordReadinessMetric, summariseMetrics, evaluateReadinessAlerts,
  READINESS_ALERT_THRESHOLDS, type MetricRow,
} from "../_shared/readiness-metrics.ts";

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

    if (action === "record_template_event") {
      // Phase 1 governance trail: self-enroll toggles, lifecycle changes and
      // blocked publish attempts on a cloud access template.
      const templateId = String(body.template_id || "");
      if (!templateId) return errorResponse("template_id is required", 400);
      const event = String(body.event || "");
      const ACTIONS: Record<string, string> = {
        self_enroll_changed: "template.self_enroll_changed",
        status_changed: "template.status_changed",
        publish_blocked: "template.publish_blocked",
        session_quota_changed: "template.session_quota_changed",
      };
      const auditAction = ACTIONS[event];
      if (!auditAction) return errorResponse(`Unknown event: ${event}`, 400);

      const { data: tpl } = await admin
        .from("access_templates").select("name, provider, status, self_enroll").eq("id", templateId).maybeSingle();
      if (!tpl) return errorResponse("Template not found", 404);

      const blockers = Array.isArray(body.blockers) ? body.blockers : [];
      const message = event === "self_enroll_changed"
        ? `Self-enroll ${body.to ? "enabled — template is visible to all signed-in users once published" : "disabled — assignment required"}`
        : event === "session_quota_changed"
        ? `Session quota changed from ${body.from ?? "?"} to ${body.to ?? "?"}`
        : event === "status_changed"
          ? `Template status changed from ${body.from ?? "?"} to ${body.to ?? "?"}`
          : `Publish blocked by readiness validation: ${
            blockers.map((b: { field?: string }) => b.field).filter(Boolean).join(", ")
              || String(body.server_message ?? "incomplete provider binding")
          }`;

      await recordAudit(admin, {
        actorId: auth.userId,
        actorEmail: auth.email,
        actorType: "user",
        action: auditAction,
        entityType: "access_template",
        entityId: templateId,
        entityLabel: tpl.name ?? null,
        outcome: event === "publish_blocked" ? "blocked" : "success",
        changes: {
          provider: tpl.provider,
          from: body.from ?? null,
          to: body.to ?? null,
          blockers,
          missing_fields: body.missing_fields ?? blockers.map((b: { field?: string }) => b.field ?? null),
          server_message: body.server_message ?? null,
        },
        message,
      });
      if (event === "publish_blocked") {
        void recordReadinessMetric(admin, "publish_blocked", {
          templateId,
          provider: typeof tpl.provider === "string" ? tpl.provider : null,
        });
      }
      return jsonResponse({ recorded: true });
    }

    if (action === "readiness_metrics") {
      // Polling-cost dashboard: raw minute buckets + rolling summary + alerts.
      const hours = Math.min(Math.max(Number(body.hours ?? 24) || 24, 1), 168);
      const since = new Date(Date.now() - hours * 3_600_000).toISOString();

      let query = admin
        .from("readiness_metrics")
        .select("bucket_minute, metric, provider, template_id, count")
        .gte("bucket_minute", since)
        .order("bucket_minute", { ascending: true })
        .limit(10_000);
      if (body.provider) query = query.eq("provider", String(body.provider));
      if (body.template_id) query = query.eq("template_id", String(body.template_id));

      const { data, error } = await query;
      if (error) return errorResponse(error.message, 500);

      const rows = (data ?? []) as MetricRow[];
      const summary = summariseMetrics(rows, hours);
      // The alert window is the last hour, so a spike is not diluted by a long lookback.
      const recentCut = Date.now() - 3_600_000;
      const recent = rows.filter((r) => new Date(r.bucket_minute).getTime() >= recentCut);
      const alerts = evaluateReadinessAlerts(summariseMetrics(recent, 1));

      if (alerts.length && body.persist_alerts !== false) {
        // Reuse the existing operational alert feed instead of a parallel one.
        const { data: existing } = await admin
          .from("capacity_cost_alerts")
          .select("metric")
          .eq("kind", "readiness_polling")
          .gte("created_at", new Date(Date.now() - 3_600_000).toISOString());
        const seen = new Set((existing ?? []).map((r: { metric: string }) => r.metric));
        const fresh = alerts.filter((a) => !seen.has(a.metric));
        if (fresh.length) {
          await admin.from("capacity_cost_alerts").insert(
            fresh.map((a) => ({
              kind: "readiness_polling",
              metric: a.metric,
              value: a.value,
              threshold: a.threshold,
              severity: a.severity,
              message: a.message,
            })),
          );
        }
      }

      return jsonResponse({
        window_hours: hours,
        rows,
        summary,
        alerts,
        thresholds: READINESS_ALERT_THRESHOLDS,
      });
    }

    if (action === "record_identity_change") {
      // Who set/cleared a learner's cloud identity (Azure object id, GCP principal email).
      const targetUserId = String(body.user_id || "");
      if (!targetUserId) return errorResponse("user_id is required", 400);
      const changes = diffRecords(
        (body.before ?? {}) as Record<string, unknown>,
        (body.after ?? {}) as Record<string, unknown>,
      );
      if (Object.keys(changes).length === 0) return jsonResponse({ recorded: false });

      const { data: prof } = await admin
        .from("profiles").select("email, display_name").eq("user_id", targetUserId).maybeSingle();

      await recordAudit(admin, {
        actorId: auth.userId,
        actorEmail: auth.email,
        actorType: "user",
        action: "user.cloud_identity_updated",
        entityType: "profile",
        entityId: targetUserId,
        entityLabel: prof?.email ?? prof?.display_name ?? null,
        changes: { fields: Object.keys(changes), diff: changes },
        message: `Updated cloud identity fields: ${Object.keys(changes).join(", ")}`,
      });
      return jsonResponse({ recorded: true, fields: Object.keys(changes) });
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
