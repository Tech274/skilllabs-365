import { corsHeadersFor, requireUser, requireOwnerOrAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import { reconcileVms, VM_RECONCILE_COLS, type ReconcileVm } from "../_shared/vm-reconcile.ts";

// P2a: every row with a cloud id is reconciled against provider truth (no more
// provisioning|starting early-return). reconcileVms is write-idempotent, so the
// 4s ready-gate poll produces no writes/events/audit when nothing changed.
Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const auth = await requireUser(req);
    if (auth instanceof Response) return auth;

    const { vm_id } = await req.json();
    if (!vm_id) return errorResponse("vm_id is required", 400);

    const admin = serviceClient();
    const { data: vm } = await admin.from("virtual_machines").select(VM_RECONCILE_COLS).eq("id", vm_id).maybeSingle();
    if (!vm) return errorResponse("VM not found", 404);

    const forbidden = await requireOwnerOrAdmin(auth, vm.user_id);
    if (forbidden) return forbidden;

    if (!vm.azure_vm_id) {
      return jsonResponse({ status: vm.status, public_ip: vm.public_ip ?? null, private_ip: vm.private_ip ?? null, changed: false });
    }

    // Status writes use the service role (learners only have SELECT on virtual_machines).
    const [r] = await reconcileVms(admin, [vm as ReconcileVm], { source: "check-vm-status" });
    return jsonResponse({
      status: r.after.status,
      public_ip: r.after.public_ip,
      private_ip: r.after.private_ip,
      changed: r.changed,
      code: r.code ?? null,
      // H2: drift is informational only; callers act on `status`.
      ...(r.would_be ? { drift: { cloud_state: r.cloud_state, would_be: r.would_be } } : {}),
    });
  } catch (error: unknown) {
    console.error("check-vm-status error:", error);
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : "Unknown error" }),
      { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
