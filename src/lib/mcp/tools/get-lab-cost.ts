import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { supabaseForUser, notAuthenticated } from "../supabase";

/** Hours between two instants, floored at zero. */
const hoursBetween = (from: string, to: Date) =>
  Math.max(0, (to.getTime() - new Date(from).getTime()) / 3_600_000);

export default defineTool({
  name: "get_lab_cost",
  title: "Get lab cost snapshot",
  description:
    "Return the accrued cost for one lab VM (hourly rate, billable hours, running total) plus its resource tags, so spend can be attributed per lab.",
  inputSchema: {
    vm_id: z.string().uuid().describe("The lab VM id, as returned by list_labs."),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ vm_id }, ctx) => {
    if (!ctx.isAuthenticated()) return notAuthenticated;
    const supabase = supabaseForUser(ctx);

    const { data: vm, error } = await supabase
      .from("virtual_machines")
      .select(
        "id, provider, region, vm_size, status, hourly_rate, cost_currency, resource_tags, created_at, updated_at, expires_at",
      )
      .eq("id", vm_id)
      .maybeSingle();
    if (error) return { content: [{ type: "text", text: error.message }], isError: true };
    if (!vm) return { content: [{ type: "text", text: "No lab with that id is visible to you." }], isError: true };

    const stillBilling = ["running", "starting", "provisioning"].includes(vm.status);
    const endRef = stillBilling ? new Date() : new Date(vm.updated_at);
    const hours = hoursBetween(vm.created_at, endRef);
    const rate = Number(vm.hourly_rate ?? 0);
    const total = Number((rate * hours).toFixed(4));

    const snapshot = {
      vm_id: vm.id,
      provider: vm.provider,
      region: vm.region,
      instance_type: vm.vm_size,
      status: vm.status,
      currency: vm.cost_currency ?? "USD",
      hourly_rate: rate,
      billable_hours: Number(hours.toFixed(3)),
      estimated_cost: total,
      accruing: stillBilling,
      resource_tags: vm.resource_tags ?? {},
      expires_at: vm.expires_at,
    };

    return {
      content: [{
        type: "text",
        text:
          `${snapshot.currency} ${total.toFixed(2)} so far — ${snapshot.billable_hours.toFixed(2)}h @ ${rate.toFixed(4)}/hr on ${vm.vm_size} (${vm.provider} ${vm.region})${stillBilling ? ", still accruing" : ""}.`,
      }],
      structuredContent: snapshot,
    };
  },
});
