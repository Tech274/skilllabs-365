import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { notAuthenticated, supabaseApiKey, supabaseForUser, supabaseFunctionUrl } from "../supabase";

export default defineTool({
  name: "stop_lab",
  title: "Stop or delete a lab VM",
  description:
    "Stop (deallocate) or permanently delete a lab virtual machine the signed-in user owns. Deleting terminates the cloud resources and cannot be undone.",
  inputSchema: {
    vm_id: z.string().uuid().describe("The lab VM id, as returned by list_labs."),
    action: z.enum(["stop", "delete"]).default("stop").describe(
      "'stop' deallocates the VM so it stops billing compute; 'delete' terminates it permanently.",
    ),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  handler: async ({ vm_id, action }, ctx) => {
    if (!ctx.isAuthenticated()) return notAuthenticated;
    const supabase = supabaseForUser(ctx);

    // RLS decides visibility: a lab the caller cannot see cannot be stopped.
    const { data: vm, error } = await supabase
      .from("virtual_machines")
      .select("id, status, provider, region")
      .eq("id", vm_id)
      .maybeSingle();
    if (error) return { content: [{ type: "text", text: error.message }], isError: true };
    if (!vm) return { content: [{ type: "text", text: "No lab with that id is visible to you." }], isError: true };
    if (vm.status === "terminated") {
      return { content: [{ type: "text", text: "That lab is already terminated." }] };
    }

    // The cleanup function owns cloud-side teardown and audit logging; calling it
    // with the caller's token keeps the same ownership checks the app enforces.
    const res = await fetch(supabaseFunctionUrl("cleanup-idle-labs"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: supabaseApiKey(),
        Authorization: `Bearer ${ctx.getToken()}`,
      },
      body: JSON.stringify({ vm_id, action: action === "delete" ? "delete-vm" : "stop-vm" }),
    });

    const body = await res.text();
    if (!res.ok) {
      return {
        content: [{ type: "text", text: `Could not ${action} the lab (${res.status}): ${body}` }],
        isError: true,
      };
    }

    return {
      content: [{
        type: "text",
        text: `Lab ${vm_id.slice(0, 8)} (${vm.provider} ${vm.region}) — ${action} requested successfully.`,
      }],
      structuredContent: { vm_id, action, response: safeJson(body) },
    };
  },
});

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
