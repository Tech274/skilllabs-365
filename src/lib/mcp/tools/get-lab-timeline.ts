import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { supabaseForUser, notAuthenticated } from "../supabase";

export default defineTool({
  name: "get_lab_timeline",
  title: "Get lab provisioning timeline",
  description:
    "Return the step-by-step provisioning timeline for one lab VM (queued, network, VM create, gateway, errors), newest last. Use it to explain why a lab failed to launch.",
  inputSchema: {
    vm_id: z.string().uuid().describe("The lab VM id, as returned by list_labs."),
    limit: z.number().int().min(1).max(200).default(50).describe("Maximum number of timeline events."),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ vm_id, limit }, ctx) => {
    if (!ctx.isAuthenticated()) return notAuthenticated;
    const supabase = supabaseForUser(ctx);

    const { data: vm, error: vmError } = await supabase
      .from("virtual_machines")
      .select("id, provider, region, status, vm_size, created_at, expires_at")
      .eq("id", vm_id)
      .maybeSingle();
    if (vmError) return { content: [{ type: "text", text: vmError.message }], isError: true };
    if (!vm) {
      return {
        content: [{ type: "text", text: "No lab with that id is visible to you." }],
        isError: true,
      };
    }

    const { data, error } = await supabase
      .from("provisioning_events")
      .select("step, status, source, message, detail, duration_ms, created_at")
      .eq("vm_id", vm_id)
      .order("created_at", { ascending: true })
      .limit(limit ?? 50);
    if (error) return { content: [{ type: "text", text: error.message }], isError: true };

    const events = data ?? [];
    const lastError = [...events].reverse().find((e) => e.status === "failed") ?? null;
    const text = [
      `Lab ${vm.id.slice(0, 8)} · ${vm.provider} ${vm.region} · ${vm.status}`,
      ...events.map((e) => `${e.created_at} [${e.status}] ${e.step}: ${e.message ?? ""}`),
    ].join("\n");

    return {
      content: [{ type: "text", text }],
      structuredContent: { vm, events, last_error: lastError },
    };
  },
});
