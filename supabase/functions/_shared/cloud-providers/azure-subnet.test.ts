import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { ensureAzureSubnet, resourceGroupFromId, vnetIdFromSubnetId, type AzureRuntime } from "./azure-runtime.ts";

const SUB = "00000000-0000-0000-0000-000000000001";
const EXISTING_SUBNET =
  `/subscriptions/${SUB}/resourceGroups/rg-labs/providers/Microsoft.Network/virtualNetworks/vnet-a/subnets/default`;

function runtime(overrides: Partial<AzureRuntime> = {}): AzureRuntime {
  return {
    accountId: "acct-1",
    displayName: "Azure Lab Sub",
    tenantId: "tenant",
    clientId: "client",
    clientSecret: "secret",
    subscriptionId: SUB,
    resourceGroup: "rg-default",
    subnetId: "",
    defaultRegion: "eastus",
    ...overrides,
  } as AzureRuntime;
}

/** Minimal service-client stub capturing the config written back. */
function adminStub() {
  const updates: Record<string, unknown>[] = [];
  const api = {
    from() {
      return {
        select() { return this; },
        eq() { return this; },
        maybeSingle() { return Promise.resolve({ data: { config: {} } }); },
        update(values: Record<string, unknown>) {
          updates.push(values);
          return { eq: () => Promise.resolve({ error: null }) };
        },
      };
    },
  };
  return { api, updates };
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response) {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(handler(String(input), init))) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

const tokenResponse = () => new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });

Deno.test("keeps a configured subnet and reports its parent VNet", async () => {
  const { api } = adminStub();
  const res = await ensureAzureSubnet(api, runtime({ subnetId: EXISTING_SUBNET }), "eastus");
  assertEquals(res.source, "configured");
  assertEquals(res.created, false);
  assertEquals(res.subnetId, EXISTING_SUBNET);
  assertEquals(res.vnetId, vnetIdFromSubnetId(EXISTING_SUBNET));
  assertEquals(res.resourceGroup, "rg-labs");
  assert(res.resolvedAt >= res.startedAt);
});

Deno.test("discovers an existing subnet when the provider leaves it blank", async () => {
  const { api, updates } = adminStub();
  const restore = stubFetch((url) => {
    if (url.includes("login.microsoftonline.com") || url.includes("/oauth2/")) return tokenResponse();
    if (url.includes("/providers/Microsoft.Network/virtualNetworks?")) {
      return new Response(JSON.stringify({
        value: [{ location: "eastus", properties: { subnets: [{ id: EXISTING_SUBNET }] } }],
      }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  });
  try {
    const res = await ensureAzureSubnet(api, runtime(), "eastus");
    assertEquals(res.source, "discovered");
    assertEquals(res.created, false);
    assertEquals(res.subnetId, EXISTING_SUBNET);
    assertEquals(res.resourceGroup, "rg-labs");
    // The resolved id is persisted so later provisions skip the lookup.
    assertEquals((updates[0]?.config as Record<string, string>)?.subnet_id, EXISTING_SUBNET);
  } finally {
    restore();
  }
});

Deno.test("creates the lab network when the subscription has no usable subnet", async () => {
  const { api } = adminStub();
  const calls: string[] = [];
  const restore = stubFetch((url, init) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.includes("login.microsoftonline.com") || url.includes("/oauth2/")) return tokenResponse();
    if (url.includes("/providers/Microsoft.Network/virtualNetworks?")) {
      return new Response(JSON.stringify({ value: [] }), { status: 200 });
    }
    // The deterministic managed subnet does not exist yet, so the GET probe
    // must 404 before the create path is exercised.
    if ((init?.method ?? "GET") === "GET" && url.includes("/subnets/")) {
      return new Response(JSON.stringify({ error: { code: "NotFound" } }), { status: 404 });
    }
    return new Response(JSON.stringify({ id: "created" }), { status: 200 });
  });
  try {
    const res = await ensureAzureSubnet(api, runtime(), "eastus");
    assertEquals(res.source, "created");
    assertEquals(res.created, true);
    assert(res.subnetId.includes("/virtualNetworks/"));
    assertEquals(resourceGroupFromId(res.subnetId), res.resourceGroup);
    assert(calls.some((c) => c.startsWith("PUT") && c.includes("resourcegroups/")));
  } finally {
    restore();
  }
});
