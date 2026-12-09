// Starts the per-user Notion OAuth consent for the signed-in instructor/admin.
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { authorizeAppUserOAuth } from "../_shared/appUserConnector.ts";
import { getConnectionKeyForUser } from "../_shared/appUserConnections.ts";

const GATEWAY_BASE_URL = "https://connector-gateway.lovable.dev";
const CONNECTOR_ID = "notion";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Sign in required" }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return json({ error: "Sign in required" }, 401);

    const clientAPIKey = Deno.env.get("NOTION_APP_USER_CONNECTOR_CLIENT_API_KEY");
    if (!clientAPIKey) {
      return json({
        error: "NOTION_NOT_CONFIGURED",
        message:
          "Notion importing is not switched on yet. An administrator needs to set up the Notion connection for this workspace before instructors can link their Notion account.",
      }, 503);
    }

    const payload = await req.json().catch(() => ({}));
    const origin = typeof payload?.origin === "string" ? payload.origin : "";
    if (!/^https?:\/\/[\w.-]+(:\d+)?$/.test(origin)) return json({ error: "Invalid origin" }, 400);

    const existing = await getConnectionKeyForUser(user.id, CONNECTOR_ID);

    const { authorizationUrl } = await authorizeAppUserOAuth({
      gatewayBaseUrl: GATEWAY_BASE_URL,
      connectorId: CONNECTOR_ID,
      appUserId: user.id,
      clientAPIKey,
      returnUrl: new URL("/oauth/notion/return", origin).toString(),
      connectionAPIKey: existing ?? undefined,
    });

    return json({ authorizationUrl });
  } catch (error) {
    console.error("app-user-oauth-start failed:", error);
    return json({ error: (error as Error).message }, 500);
  }
});
