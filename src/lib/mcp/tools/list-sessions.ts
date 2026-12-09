import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { supabaseForUser, notAuthenticated } from "../supabase";

export default defineTool({
  name: "list_sessions",
  title: "List lab sessions",
  description:
    "List remote-desktop lab sessions visible to the signed-in user, with status, region, connection quality, idle minutes, reconnects and disconnect reason.",
  inputSchema: {
    active_only: z.boolean().default(false).describe("Only return sessions that are still active."),
    limit: z.number().int().min(1).max(100).default(20).describe("Maximum number of sessions to return."),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ active_only, limit }, ctx) => {
    if (!ctx.isAuthenticated()) return notAuthenticated;
    const supabase = supabaseForUser(ctx);

    let query = supabase
      .from("sessions")
      .select(
        "id, vm_id, lab_template_id, status, region, connection_quality, idle_minutes, reconnects, disconnects, disconnect_reason, started_at, last_activity_at, ended_at",
      )
      .order("started_at", { ascending: false })
      .limit(limit ?? 20);
    if (active_only) query = query.eq("status", "active");

    const { data, error } = await query;
    if (error) return { content: [{ type: "text", text: error.message }], isError: true };

    const sessions = data ?? [];
    const summary = sessions.length
      ? sessions
        .map((s) => `${s.id.slice(0, 8)} · ${s.status} · ${s.region} · idle ${s.idle_minutes}m · started ${s.started_at}`)
        .join("\n")
      : "No sessions found.";

    return {
      content: [{ type: "text", text: summary }],
      structuredContent: { count: sessions.length, sessions },
    };
  },
});
