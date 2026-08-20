import { defineTool } from "@lovable.dev/mcp-js";
import { supabaseForUser, notAuthenticated } from "../supabase";

export default defineTool({
  name: "whoami",
  title: "Who am I",
  description:
    "Return the signed-in Skilltrack-365 user: display name, email and platform roles (admin, instructor, student).",
  inputSchema: {},
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async (_input, ctx) => {
    if (!ctx.isAuthenticated()) return notAuthenticated;
    const supabase = supabaseForUser(ctx);
    const userId = ctx.getUserId();

    const [{ data: profile }, { data: roles }] = await Promise.all([
      supabase.from("profiles").select("display_name, email, created_at").eq("user_id", userId).maybeSingle(),
      supabase.from("user_roles").select("role").eq("user_id", userId),
    ]);

    const result = {
      user_id: userId,
      email: profile?.email ?? ctx.getUserEmail() ?? null,
      display_name: profile?.display_name ?? null,
      roles: (roles ?? []).map((r) => r.role),
      member_since: profile?.created_at ?? null,
    };

    return {
      content: [{
        type: "text",
        text: `${result.display_name ?? result.email ?? "User"} — roles: ${result.roles.join(", ") || "none"}`,
      }],
      structuredContent: result,
    };
  },
});
