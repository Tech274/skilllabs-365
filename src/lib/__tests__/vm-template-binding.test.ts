import { describe, expect, it } from "vitest";
import {
  mergeVmBindingConfig,
  requiredVmBindingFields,
  validateVmBinding,
  vmBindingReadinessSummary,
} from "../vm-template-binding";

const AZURE_OK = {
  subscription_id: "11111111-2222-3333-4444-555555555555",
  resource_group: "rg-labs",
  region: "eastus",
  subnet_id: "/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-labs/providers/Microsoft.Network/virtualNetworks/vnet/subnets/labs",
  vm_size: "Standard_B2s",
  image_reference: "Canonical:0001-com-ubuntu-server-jammy:22_04-lts:latest",
  admin_username: "labuser",
  admin_password_source: "provider_account",
  guacamole_connection_mode: "ssh",
  network_security_group_id: "/subscriptions/x/nsg",
  idle_timeout_minutes: 15,
  max_session_minutes: 120,
};

const AWS_OK = {
  account_id: "123456789012",
  region: "us-east-1",
  vpc_id: "vpc-0abc",
  subnet_id: "subnet-0abc",
  security_group_id: "sg-0abc",
  ami_id: "ami-0abc",
  instance_type: "t3.medium",
  admin_username: "ec2-user",
  connection_protocol: "ssh",
  guacamole_gateway_cidr: "10.0.0.0/24",
  idle_timeout_minutes: 15,
  max_session_minutes: 120,
};

const GCP_OK = {
  project_id: "skilltrack-labs",
  zone: "us-central1-a",
  network: "default",
  subnet: "default",
  machine_type: "e2-medium",
  image_project: "debian-cloud",
  image_family: "debian-12",
  service_account: "labs@skilltrack-labs.iam.gserviceaccount.com",
  admin_username: "labuser",
  connection_protocol: "ssh",
  idle_timeout_minutes: 15,
  max_session_minutes: 120,
};

describe("requiredVmBindingFields", () => {
  it("lists the Azure required fields", () => {
    expect(requiredVmBindingFields("azure")).toEqual([
      "subscription_id",
      "resource_group",
      "region",
      "subnet_id",
      "vm_size",
      "image_reference",
      "admin_username",
      "admin_password_source",
      "guacamole_connection_mode",
    ]);
  });

  it("lists the AWS required fields", () => {
    expect(requiredVmBindingFields("aws")).toEqual([
      "account_id",
      "region",
      "subnet_id",
      "security_group_id",
      "ami_id",
      "instance_type",
      "admin_username",
      "connection_protocol",
    ]);
  });

  it("lists the GCP required fields", () => {
    expect(requiredVmBindingFields("gcp")).toEqual([
      "project_id",
      "zone",
      "network",
      "machine_type",
      "image_project",
      "admin_username",
      "connection_protocol",
    ]);
  });
});

describe("validateVmBinding — Azure", () => {
  it("passes on a complete binding", () => {
    const r = validateVmBinding("azure", AZURE_OK);
    expect(r.ready).toBe(true);
    expect(r.blockers).toEqual([]);
  });

  it("blocks every missing required field", () => {
    const r = validateVmBinding("azure", {});
    expect(r.ready).toBe(false);
    expect(r.blockers.map((b) => b.field)).toEqual(requiredVmBindingFields("azure"));
  });

  it("rejects a non-GUID subscription and a bad connection mode", () => {
    const r = validateVmBinding("azure", { ...AZURE_OK, subscription_id: "not-a-guid", guacamole_connection_mode: "telnet" });
    expect(r.ready).toBe(false);
    expect(r.blockers.map((b) => b.field)).toContain("subscription_id");
    expect(r.blockers.map((b) => b.field)).toContain("guacamole_connection_mode");
  });

  it("warns about expensive sizes without blocking", () => {
    const r = validateVmBinding("azure", { ...AZURE_OK, vm_size: "Standard_D16s_v5" });
    expect(r.ready).toBe(true);
    expect(r.warnings.map((w) => w.field)).toContain("vm_size");
  });
});

describe("validateVmBinding — AWS", () => {
  it("passes on a complete binding", () => {
    expect(validateVmBinding("aws", AWS_OK).ready).toBe(true);
  });

  it("blocks every missing required field", () => {
    const r = validateVmBinding("aws", {});
    expect(r.blockers.map((b) => b.field)).toEqual(requiredVmBindingFields("aws"));
  });

  it("rejects malformed identifiers", () => {
    const r = validateVmBinding("aws", { ...AWS_OK, account_id: "12", subnet_id: "sn-1", security_group_id: "grp", ami_id: "img" });
    const fields = r.blockers.map((b) => b.field);
    expect(fields).toEqual(expect.arrayContaining(["account_id", "subnet_id", "security_group_id", "ami_id"]));
  });
});

describe("validateVmBinding — GCP", () => {
  it("passes on a complete binding", () => {
    expect(validateVmBinding("gcp", GCP_OK).ready).toBe(true);
  });

  it("accepts an image ID instead of an image family", () => {
    const { image_family: _f, ...rest } = GCP_OK;
    expect(validateVmBinding("gcp", { ...rest, image_id: "projects/debian-cloud/global/images/x" }).ready).toBe(true);
  });

  it("blocks when neither image family nor image ID is set", () => {
    const { image_family: _f, ...rest } = GCP_OK;
    const r = validateVmBinding("gcp", rest);
    expect(r.ready).toBe(false);
    expect(r.blockers.map((b) => b.field)).toContain("image_family");
  });

  it("rejects a malformed zone", () => {
    const r = validateVmBinding("gcp", { ...GCP_OK, zone: "us-central1" });
    expect(r.blockers.map((b) => b.field)).toContain("zone");
  });
});

describe("provider account defaults", () => {
  it("satisfies missing template fields", () => {
    const { subscription_id: _s, region: _r, ...partial } = AZURE_OK;
    const r = validateVmBinding("azure", partial, { subscription_id: AZURE_OK.subscription_id, region: "eastus" });
    expect(r.ready).toBe(true);
  });

  it("does not inherit when the template explicitly blanks the field", () => {
    const r = validateVmBinding("azure", { ...AZURE_OK, region: "" }, { region: "eastus" });
    expect(r.ready).toBe(false);
    expect(r.blockers.map((b) => b.field)).toEqual(["region"]);
  });

  it("lets the template override an inherited value", () => {
    const merged = mergeVmBindingConfig({ region: "westus", subnet_id: undefined }, { region: "eastus", subnet_id: "subnet-x" });
    expect(merged.region).toBe("westus");
    expect(merged.subnet_id).toBe("subnet-x");
  });
});

describe("session timeouts", () => {
  it("blocks an idle timeout longer than the max session", () => {
    const r = validateVmBinding("aws", { ...AWS_OK, idle_timeout_minutes: 300 });
    expect(r.ready).toBe(false);
    expect(r.blockers.map((b) => b.field)).toContain("idle_timeout_minutes");
  });

  it("warns when timeouts are omitted", () => {
    const { idle_timeout_minutes: _i, max_session_minutes: _m, ...rest } = AWS_OK;
    const r = validateVmBinding("aws", rest);
    expect(r.ready).toBe(true);
    expect(r.warnings.map((w) => w.field)).toEqual(expect.arrayContaining(["idle_timeout_minutes", "max_session_minutes"]));
  });
});

describe("vmBindingReadinessSummary", () => {
  it("reports blocked when blockers exist", () => {
    const s = vmBindingReadinessSummary([{ field: "region", message: "x" }], [{ field: "vm_size", message: "y" }]);
    expect(s.status).toBe("blocked");
    expect(s.tone).toBe("destructive");
    expect(s.blockerCount).toBe(1);
  });

  it("reports attention when only warnings exist", () => {
    expect(vmBindingReadinessSummary([], [{ field: "vm_size", message: "y" }]).status).toBe("attention");
  });

  it("reports ready when clean", () => {
    expect(vmBindingReadinessSummary([], []).status).toBe("ready");
  });
});
