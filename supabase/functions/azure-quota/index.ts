import { resolveAzureRuntime } from "../_shared/cloud-providers/azure-runtime.ts";
import { corsHeadersFor } from "../_shared/auth.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";



async function getAzureToken(tenantId: string, clientId: string, clientSecret: string): Promise<string> {
  const res = await fetch(
    `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: "https://management.azure.com/.default",
      }),
    }
  );
  if (!res.ok) throw new Error(`Azure auth failed: ${await res.text()}`);
  return (await res.json()).access_token;
}

Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    // Auth check — validate the caller's JWT with the anon client so that
    // asymmetric (signing-key) tokens verify correctly.
    const authHeader = req.headers.get("authorization") ?? req.headers.get("Authorization");
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    let userId: string | null = null;
    const authClient = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY")!, {
      auth: { autoRefreshToken: false, persistSession: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data: claimsData } = await authClient.auth.getClaims(token);
    userId = (claimsData?.claims?.sub as string | undefined) ?? null;
    if (!userId) {
      const { data: userData } = await supabase.auth.getUser(token);
      userId = userData?.user?.id ?? null;
    }
    if (!userId) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Check admin role
    const { data: hasAdmin } = await supabase.rpc("has_role", { _user_id: userId, _role: "admin" });
    if (!hasAdmin) {
      return new Response(JSON.stringify({ error: "Admin access required" }), {
        status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Quotas are reported for the default Azure resource provider account.
    const azure = await resolveAzureRuntime(supabase, null);
    const azureToken = await getAzureToken(azure.tenantId, azure.clientId, azure.clientSecret);

    // Fetch compute usage for East US (primary region)
    const regions = ["eastus", "centralindia"];
    const quotaData: Record<string, any> = {};
    const availableFamilies: Record<string, any> = {};

    for (const region of regions) {
      const res = await fetch(
        `https://management.azure.com/subscriptions/${azure.subscriptionId}/providers/Microsoft.Compute/locations/${region}/usages?api-version=2024-03-01`,
        { headers: { Authorization: `Bearer ${azureToken}` } }
      );

      if (res.ok) {
        const data = await res.json();
        const usages = data.value || [];

        // Key families kept for the dashboard cards, plus every family that has
        // an approved (non-zero) limit so admins can pick a usable VM size.
        const families = ["standardBSFamily", "standardBasv2Family", "standardDSv2Family", "standardDSv3Family", "cores"];
        const regionQuota: any[] = [];
        const available: any[] = [];

        for (const usage of usages) {
          const name = usage.name?.value || "";
          const row = {
            family: name,
            name: usage.name?.localizedValue || name,
            currentUsage: usage.currentValue || 0,
            limit: usage.limit || 0,
            unit: usage.unit || "Count",
          };
          if (families.includes(name)) regionQuota.push(row);
          if ((usage.limit || 0) > 0 && /Family$/i.test(name)) available.push(row);
        }

        available.sort((a, b) => (b.limit - b.currentUsage) - (a.limit - a.currentUsage));
        quotaData[region] = regionQuota;
        availableFamilies[region] = available.slice(0, 15);
      } else {
        quotaData[region] = [];
        availableFamilies[region] = [];
      }

    }

    // Also get DB VM counts by status
    const { data: vmCounts } = await supabase
      .from("virtual_machines")
      .select("status");

    const statusCounts: Record<string, number> = {};
    if (vmCounts) {
      for (const vm of vmCounts) {
        statusCounts[vm.status] = (statusCounts[vm.status] || 0) + 1;
      }
    }

    return new Response(
      JSON.stringify({ quotas: quotaData, available_families: availableFamilies, vm_status_counts: statusCounts }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error: unknown) {
    console.error("azure-quota error:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return new Response(
      JSON.stringify({ error: message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
