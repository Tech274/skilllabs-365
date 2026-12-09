// Access request workflow.
//
// Learners cannot see or launch anything they are not explicitly entitled to,
// so they need a way to *ask*. This function owns the whole lifecycle:
// listing requestable resources, creating a request, and reviewing it.
// Approval is what actually writes the entitlement row
// (student_lab_assignments / template_assignments) — the client never does.
import { corsHeadersFor, errorResponse, jsonResponse, requireUser } from "../_shared/auth.ts";

// deno-lint-ignore no-explicit-any -- the edge runtime supabase-js client is untyped here.
type Db = any;

type ResourceType = "vm_lab" | "cloud_access";

interface ReviewerScope {
  isAdmin: boolean;
  /** Lab template ids this instructor owns. Empty for non-instructors. */
  instructorLabIds: string[];
}

async function reviewerScope(admin: Db, userId: string): Promise<ReviewerScope> {
  const { data: isAdmin } = await admin.rpc("is_platform_admin", { _user_id: userId });
  const { data: labs } = await admin
    .from("lab_assignments").select("lab_template_id").eq("instructor_id", userId);
  return {
    isAdmin: isAdmin === true,
    instructorLabIds: (labs ?? []).map((l: { lab_template_id: string }) => l.lab_template_id),
  };
}

/** Pure scope rule, kept separate so it can be unit tested. */
export function canReview(
  scope: ReviewerScope,
  resourceType: ResourceType,
  resourceId: string,
): boolean {
  if (scope.isAdmin) return true;
  // Instructors review VM labs they own — never cloud access.
  if (resourceType !== "vm_lab") return false;
  return scope.instructorLabIds.includes(resourceId);
}

async function labelsFor(admin: Db, rows: { resource_type: string; resource_id: string }[]) {
  const labIds = rows.filter((r) => r.resource_type === "vm_lab").map((r) => r.resource_id);
  const tplIds = rows.filter((r) => r.resource_type === "cloud_access").map((r) => r.resource_id);
  const map = new Map<string, { name: string; provider: string | null }>();
  if (labIds.length) {
    const { data } = await admin.from("lab_templates").select("id, name, provider").in("id", labIds);
    for (const l of data ?? []) map.set(l.id, { name: l.name, provider: l.provider ?? null });
  }
  if (tplIds.length) {
    const { data } = await admin.from("access_templates").select("id, name, provider").in("id", tplIds);
    for (const t of data ?? []) map.set(t.id, { name: t.name, provider: t.provider ?? null });
  }
  return map;
}

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });

  try {
    const auth = await requireUser(req);
    if (auth instanceof Response) return auth;
    const admin: Db = auth.supabase;
    const userId = auth.userId;

    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? "list");
    const scope = await reviewerScope(admin, userId);

    // ---------------------------------------------------------------- list --
    if (action === "list") {
      let query = admin.from("access_requests").select("*").order("created_at", { ascending: false }).limit(500);
      if (!scope.isAdmin) {
        const ors = [`requester_id.eq.${userId}`];
        if (scope.instructorLabIds.length) {
          ors.push(`and(resource_type.eq.vm_lab,resource_id.in.(${scope.instructorLabIds.join(",")}))`);
        }
        query = query.or(ors.join(","));
      }
      const { data: rows, error } = await query;
      if (error) return errorResponse(error.message, 500);

      const labels = await labelsFor(admin, rows ?? []);
      const people = [...new Set(
        (rows ?? []).flatMap((r: Record<string, string | null>) => [r.requester_id, r.reviewer_id]).filter(Boolean),
      )] as string[];
      const profiles = new Map<string, { email: string | null; display_name: string | null }>();
      if (people.length) {
        const { data } = await admin
          .from("profiles").select("user_id, email, display_name").in("user_id", people);
        for (const p of data ?? []) profiles.set(p.user_id, { email: p.email, display_name: p.display_name });
      }

      return jsonResponse({
        requests: (rows ?? []).map((r: Record<string, unknown>) => ({
          ...r,
          resource_name: labels.get(String(r.resource_id))?.name ?? null,
          resource_provider: labels.get(String(r.resource_id))?.provider ?? null,
          requester_email: profiles.get(String(r.requester_id))?.email ?? null,
          requester_name: profiles.get(String(r.requester_id))?.display_name ?? null,
          reviewer_email: r.reviewer_id ? profiles.get(String(r.reviewer_id))?.email ?? null : null,
          can_review: canReview(scope, r.resource_type as ResourceType, String(r.resource_id)),
        })),
        is_admin: scope.isAdmin,
        is_reviewer: scope.isAdmin || scope.instructorLabIds.length > 0,
      });
    }

    // ----------------------------------------------------------- resources --
    // Everything the caller could still request: published, not yet entitled,
    // and not already waiting on a pending request.
    if (action === "resources") {
      const [{ data: labs }, { data: templates }, { data: labAssigned }, { data: tplAssigned }, { data: pending }] =
        await Promise.all([
          admin.from("lab_templates").select("id, name, provider, region, status").eq("status", "published"),
          admin.from("access_templates").select("id, name, provider, region, status").eq("status", "published"),
          admin.from("student_lab_assignments").select("lab_template_id").eq("student_id", userId).is("revoked_at", null),
          admin.from("template_assignments").select("template_id").eq("assignee_id", userId).is("revoked_at", null),
          admin.from("access_requests").select("resource_type, resource_id").eq("requester_id", userId).eq("status", "pending"),
        ]);

      const takenLabs = new Set((labAssigned ?? []).map((r: { lab_template_id: string }) => r.lab_template_id));
      const takenTpls = new Set((tplAssigned ?? []).map((r: { template_id: string }) => r.template_id));
      for (const p of pending ?? []) {
        (p.resource_type === "vm_lab" ? takenLabs : takenTpls).add(p.resource_id);
      }

      return jsonResponse({
        vm_labs: (labs ?? [])
          .filter((l: { id: string }) => !takenLabs.has(l.id))
          .map((l: Record<string, unknown>) => ({ ...l, resource_type: "vm_lab" })),
        cloud_access: (templates ?? [])
          .filter((t: { id: string }) => !takenTpls.has(t.id))
          .map((t: Record<string, unknown>) => ({ ...t, resource_type: "cloud_access" })),
      });
    }

    // -------------------------------------------------------------- create --
    if (action === "create") {
      const resourceType = String(body.resource_type ?? "") as ResourceType;
      const resourceId = String(body.resource_id ?? "");
      const reason = body.reason ? String(body.reason).slice(0, 2000) : null;

      if (resourceType !== "vm_lab" && resourceType !== "cloud_access") {
        return errorResponse("resource_type must be 'vm_lab' or 'cloud_access'.", 400);
      }
      if (!/^[0-9a-f-]{36}$/i.test(resourceId)) return errorResponse("A valid resource_id is required.", 400);

      if (resourceType === "vm_lab") {
        const { data: lab } = await admin.from("lab_templates").select("id, status").eq("id", resourceId).maybeSingle();
        if (!lab) return errorResponse("That lab no longer exists.", 404);
        if (lab.status !== "published") return errorResponse("That lab is not published, so it cannot be requested yet.", 400);
        const { data: already } = await admin.from("student_lab_assignments")
          .select("id").eq("lab_template_id", resourceId).eq("student_id", userId).is("revoked_at", null).maybeSingle();
        if (already) return errorResponse("You already have access to this lab.", 409);
      } else {
        const { data: tpl } = await admin.from("access_templates").select("id, status").eq("id", resourceId).maybeSingle();
        if (!tpl) return errorResponse("That cloud access template no longer exists.", 404);
        if (tpl.status !== "published") return errorResponse("That template is not published, so it cannot be requested yet.", 400);
        const { data: already } = await admin.from("template_assignments")
          .select("id").eq("template_id", resourceId).eq("assignee_id", userId).is("revoked_at", null).maybeSingle();
        if (already) return errorResponse("You already have access to this template.", 409);
      }

      const { data: dup } = await admin.from("access_requests").select("id")
        .eq("requester_id", userId).eq("resource_type", resourceType).eq("resource_id", resourceId)
        .eq("status", "pending").maybeSingle();
      if (dup) return errorResponse("You already have a pending request for this resource.", 409);

      const { data: inserted, error } = await admin.from("access_requests")
        .insert({ requester_id: userId, resource_type: resourceType, resource_id: resourceId, reason })
        .select("*").single();
      if (error) return errorResponse(error.message, 400);

      return jsonResponse({ request: inserted });
    }

    // -------------------------------------------------------------- review --
    if (action === "review") {
      const requestId = String(body.request_id ?? "");
      const decision = String(body.decision ?? "");
      const note = body.note ? String(body.note).slice(0, 2000) : null;
      if (!requestId) return errorResponse("request_id is required.", 400);
      if (!["approved", "rejected", "cancelled"].includes(decision)) {
        return errorResponse("decision must be 'approved', 'rejected' or 'cancelled'.", 400);
      }

      const { data: reqRow } = await admin.from("access_requests").select("*").eq("id", requestId).maybeSingle();
      if (!reqRow) return errorResponse("Request not found.", 404);
      if (reqRow.status !== "pending") return errorResponse(`This request was already ${reqRow.status}.`, 409);

      if (decision === "cancelled") {
        // Only the requester withdraws their own request (admins may too).
        if (reqRow.requester_id !== userId && !scope.isAdmin) {
          return errorResponse("Only the requester can cancel this request.", 403);
        }
      } else if (!canReview(scope, reqRow.resource_type, reqRow.resource_id)) {
        return errorResponse(
          reqRow.resource_type === "cloud_access"
            ? "Cloud access requests can only be reviewed by a platform administrator."
            : "You can only review VM lab requests for labs assigned to you.",
          403,
        );
      }

      if (decision === "approved") {
        if (reqRow.resource_type === "vm_lab") {
          const { error } = await admin.from("student_lab_assignments").insert({
            lab_template_id: reqRow.resource_id,
            student_id: reqRow.requester_id,
            assigned_by: userId,
          });
          if (error && !`${error.message}`.includes("duplicate")) return errorResponse(error.message, 400);
        } else {
          const { error } = await admin.from("template_assignments").insert({
            template_id: reqRow.resource_id,
            assignee_type: "user",
            assignee_id: reqRow.requester_id,
            granted_by: userId,
          });
          if (error) return errorResponse(error.message, 400);
        }
      }

      const { data: updated, error: updErr } = await admin.from("access_requests")
        .update({ status: decision, reviewer_id: userId, reviewed_at: new Date().toISOString(), review_note: note })
        .eq("id", requestId).eq("status", "pending").select("*").single();
      if (updErr) return errorResponse(updErr.message, 400);

      // Tell the learner without making them poll.
      await admin.from("notifications").insert({
        user_id: reqRow.requester_id,
        type: `access_request_${decision}`,
        title: decision === "approved" ? "Access request approved" : `Access request ${decision}`,
        message: decision === "approved"
          ? "Your access request was approved — the resource is now available on your dashboard."
          : `Your access request was ${decision}.${note ? ` Note: ${note}` : ""}`,
      });

      return jsonResponse({ request: updated });
    }

    return errorResponse(`Unknown action "${action}".`, 400);
  } catch (e) {
    console.error("access-requests error:", e);
    return errorResponse(e instanceof Error ? e.message : "Access request failed", 500);
  }
});
