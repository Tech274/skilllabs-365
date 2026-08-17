import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { normalizeAzureRegion } from "./azure-runtime.ts";

Deno.test("normalizes real Azure locations", () => {
  assertEquals(normalizeAzureRegion("eastus"), "eastus");
  assertEquals(normalizeAzureRegion("East US"), "eastus");
  assertEquals(normalizeAzureRegion(" Central India "), "centralindia");
  assertEquals(normalizeAzureRegion("West-US2"), "westus2");
});

Deno.test("rejects placeholder and sentinel regions", () => {
  assertEquals(normalizeAzureRegion("eastus / us-east-1"), "eastus");
  assertEquals(normalizeAzureRegion("All Regions"), null);
  assertEquals(normalizeAzureRegion("any"), null);
  assertEquals(normalizeAzureRegion(""), null);
  assertEquals(normalizeAzureRegion(null), null);
  assertEquals(normalizeAzureRegion("us-east-1"), null);
});
