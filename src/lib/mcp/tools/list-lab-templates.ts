import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { supabaseForUser, notAuthenticated } from "../supabase";

export default defineTool({
  name: "list_lab_templates",
  title: "List lab templates",
  description:
    "List the lab templates the signed-in user can launch, including cloud provider, region, OS image, VM size and the allowed duration in minutes.",
  inputSchema: {
    search: z.string().trim().min(1).optional().describe("Case-insensitive match on the template name."),
    provider: z.enum(["azure", "aws", "gcp"]).optional().describe("Only return templates for this cloud provider."),
    limit: z.number().int().min(1).max(100).default(25).describe("Maximum number of templates to return."),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ search, provider, limit }, ctx) => {
    if (!ctx.isAuthenticated()) return notAuthenticated;
    const supabase = supabaseForUser(ctx);

    let query = supabase
      .from("lab_templates")
      .select("id, name, description, provider, region, os_image, vm_size, protocol, duration, idle_timeout, status")
      .order("name")
      .limit(limit ?? 25);
    if (provider) query = query.eq("provider", provider);
    if (search) query = query.ilike("name", `%${search}%`);

    const { data, error } = await query;
    if (error) return { content: [{ type: "text", text: error.message }], isError: true };

    const templates = data ?? [];
    const summary = templates.length
      ? templates
        .map((t) => `${t.name} — ${t.provider} ${t.region} · ${t.vm_size} · ${t.duration}min (${t.status})`)
        .join("\n")
      : "No lab templates available.";

    return {
      content: [{ type: "text", text: summary }],
      structuredContent: { count: templates.length, templates },
    };
  },
});
