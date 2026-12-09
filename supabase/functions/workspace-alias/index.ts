// Creates (or reuses) a learner's workspace trial identity and provisions the
// matching mailbox alias, recording the provisioning outcome for audits.
import { corsHeadersFor, errorResponse, jsonResponse, requireUser } from "../_shared/auth.ts";
import { provisionWorkspaceAlias } from "../_shared/workspace-alias.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeadersFor(req) });
  corsHeadersFor(req);
  if (req.method !== "POST") return errorResponse("Method not allowed", 405);

  const ctx = await requireUser(req);
  if (ctx instanceof Response) return ctx;

  let body: { workspace_id?: string; email?: string };
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid JSON body", 400);
  }
  const workspaceId = (body.workspace_id ?? "").trim();
  const email = (body.email ?? "").trim().toLowerCase();
  if (!workspaceId || !email || !email.includes("@")) {
    return errorResponse("workspace_id and a valid email are required", 400);
  }

  const { supabase, userId } = ctx;

  const { data: workspace } = await supabase
    .from("platform_applications")
    .select("id, name, status")
    .eq("id", workspaceId)
    .maybeSingle();
  if (!workspace || workspace.status !== "active") {
    return errorResponse("Workspace is not available", 404);
  }

  const { data: existing } = await supabase
    .from("workspace_trial_identities")
    .select("id, provisioning_status, provisioning_provider, generated_email")
    .eq("user_id", userId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  if (existing && existing.generated_email === email && existing.provisioning_status === "provisioned") {
    return jsonResponse({
      status: existing.provisioning_status,
      provider: existing.provisioning_provider,
      email,
      reused: true,
    });
  }

  const result = await provisionWorkspaceAlias(email);
  const row = {
    user_id: userId,
    workspace_id: workspaceId,
    generated_email: email,
    provisioning_status: result.status,
    provisioning_provider: result.provider,
    provisioning_detail: result.detail,
    provisioned_at: result.status === "provisioned" ? new Date().toISOString() : null,
  };

  const { error } = await supabase
    .from("workspace_trial_identities")
    .upsert(row, { onConflict: "user_id,workspace_id" });
  if (error) return errorResponse(`Failed to record trial identity: ${error.message}`, 500);

  await supabase.from("admin_audit_logs").insert({
    actor_id: userId,
    actor_type: "user",
    action: `workspace.alias_${result.status}`,
    entity_type: "workspace_trial_identity",
    entity_id: workspaceId,
    entity_label: workspace.name,
    outcome: result.status === "failed" ? "blocked" : "success",
    changes: { email, provider: result.provider, detail: result.detail },
    message: `Trial mailbox alias ${result.status} for ${workspace.name}`,
  });

  return jsonResponse({ status: result.status, provider: result.provider, detail: result.detail, email });
});
