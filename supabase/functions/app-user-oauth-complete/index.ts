// Exchanges the one-time OAuth code for the per-user Notion connection key
// and stores it encrypted against the signed-in user.
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { exchangeAppUserOAuthCode } from "../_shared/appUserConnector.ts";
import { saveConnectionKeyForUser } from "../_shared/appUserConnections.ts";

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

    const payload = await req.json().catch(() => ({}));
    const code = typeof payload?.code === "string" ? payload.code.trim() : "";
    if (!code || code.length > 4096) return json({ error: "Missing or invalid code" }, 400);

    const { connectionAPIKey, connectorId } = await exchangeAppUserOAuthCode(GATEWAY_BASE_URL, code);
    if (connectorId !== CONNECTOR_ID) return json({ error: "OAuth completion returned the wrong connector" }, 400);

    await saveConnectionKeyForUser(user.id, connectorId, connectionAPIKey);
    return json({ ok: true });
  } catch (error) {
    console.error("app-user-oauth-complete failed:", error);
    return json({ error: (error as Error).message }, 500);
  }
});
