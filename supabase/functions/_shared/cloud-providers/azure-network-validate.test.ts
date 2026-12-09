import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { parseSubnetId, sameRegion, evaluateNetworkFacts } from "./azure-network-validate.ts";

const target = { region: "eastus", resourceGroup: "labs-rg", vnetName: "labs-vnet", subnetName: "default" };

Deno.test("parseSubnetId reads a fully-qualified ARM id", () => {
  const ref = parseSubnetId(
    "/subscriptions/1111/resourceGroups/labs-rg/providers/Microsoft.Network/virtualNetworks/labs-vnet/subnets/default",
  );
  assertEquals(ref?.resourceGroup, "labs-rg");
  assertEquals(ref?.vnetName, "labs-vnet");
  assertEquals(ref?.subnetName, "default");
});

Deno.test("parseSubnetId rejects partial ids", () => {
  assertEquals(parseSubnetId("labs-vnet/default"), null);
  assertEquals(parseSubnetId(""), null);
});

Deno.test("sameRegion normalizes display names", () => {
  assertEquals(sameRegion("East US", "eastus"), true);
  assertEquals(sameRegion("eastus", "centralindia"), false);
  assertEquals(sameRegion(null, "eastus"), false);
});

Deno.test("missing resource group short-circuits with a single blocker", () => {
  const issues = evaluateNetworkFacts(
    { resourceGroupExists: false, vnetExists: false, vnetRegion: null, subnetExists: false, addressPrefix: null },
    target,
  );
  assertEquals(issues.length, 1);
  assertEquals(issues[0].code, "ResourceGroupNotFound");
});

Deno.test("missing vnet explains the InvalidResourceReference NIC failure", () => {
  const issues = evaluateNetworkFacts(
    { resourceGroupExists: true, vnetExists: false, vnetRegion: null, subnetExists: false, addressPrefix: null },
    target,
  );
  assertEquals(issues[0].code, "VNetNotFound");
  assertEquals(issues[0].suggestion.includes("InvalidResourceReference"), true);
});

Deno.test("region mismatch and missing subnet are both reported", () => {
  const issues = evaluateNetworkFacts(
    { resourceGroupExists: true, vnetExists: true, vnetRegion: "centralindia", subnetExists: false, addressPrefix: null },
    target,
  );
  assertEquals(issues.map((i) => i.code), ["RegionMismatch", "SubnetNotFound"]);
});

Deno.test("a matching network produces no issues", () => {
  const issues = evaluateNetworkFacts(
    { resourceGroupExists: true, vnetExists: true, vnetRegion: "East US", subnetExists: true, addressPrefix: "10.30.1.0/24" },
    target,
  );
  assertEquals(issues, []);
});
