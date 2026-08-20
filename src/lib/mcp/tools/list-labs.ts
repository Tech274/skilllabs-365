import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { supabaseForUser, notAuthenticated } from "../supabase";

const STATUSES = ["provisioning", "starting", "running", "deallocated", "terminated", "failed"] as const;

export default defineTool({
  name: "list_labs",
  title: "List lab VMs",
  description:
    "List the lab virtual machines visible to the signed-in user, with provider, region, status, IPs, cost rate and expiry. Filter by status to see only running labs.",
  inputSchema: {
    status: z.enum(STATUSES).optional().describe("Only return labs in this lifecycle status."),
    limit: z.number().int().min(1).max(100).default(25).describe("Maximum number of labs to return."),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ status, limit }, ctx) => {
    if (!ctx.isAuthenticated()) return notAuthenticated;
    const supabase = supabaseForUser(ctx);

    let query = supabase
      .from("virtual_machines")
      .select(
        "id, provider, region, vm_size, status, public_ip, private_ip, hourly_rate, cost_currency, expires_at, created_at, lab_template_id",
      )
      .order("created_at", { ascending: false })
      .limit(limit ?? 25);
    if (status) query = query.eq("status", status);

    const { data, error } = await query;
    if (error) return { content: [{ type: "text", text: error.message }], isError: true };

    const labs = data ?? [];
    const summary = labs.length
      ? labs.map((l) => `${l.id.slice(0, 8)} · ${l.provider} ${l.region} · ${l.vm_size} · ${l.status}`).join("\n")
      : "No labs found.";

    return {
      content: [{ type: "text", text: summary }],
      structuredContent: { count: labs.length, labs },
    };
  },
});
