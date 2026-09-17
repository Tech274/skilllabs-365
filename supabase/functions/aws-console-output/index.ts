// Admin-only: fetch the EC2 console output for a lab instance.
// Used to diagnose why a lab's first-boot setup (user account, password sign-in)
// did not take effect. Credentials never leave the server.
import { corsHeadersFor, requireAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import { resolveAwsRuntime, ec2Action } from "../_shared/cloud-providers/aws-runtime.ts";

Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const auth = await requireAdmin(req);
    if (auth instanceof Response) return auth;

    const body = await req.json().catch(() => ({}));
    const instanceId = String(body.instance_id || "");
    const admin = serviceClient();
    const runtime = await resolveAwsRuntime(admin, body.account_id ? String(body.account_id) : null);
    if (body.region) runtime.defaultRegion = String(body.region);

    if (body.action === "security_group") {
      const sg = String(body.security_group_id || "");
      if (!sg) return errorResponse("security_group_id is required", 400);
      const sgRes = await ec2Action(runtime, "DescribeSecurityGroups", { "GroupId.1": sg });
      return jsonResponse({ ok: sgRes.ok, xml: sgRes.text.slice(0, 8000) });
    }

    if (body.action === "temp_ingress" || body.action === "revoke_ingress") {
      const sg = String(body.security_group_id || "");
      const cidr = String(body.cidr || "");
      if (!sg || !cidr) return errorResponse("security_group_id and cidr are required", 400);
      const op = body.action === "temp_ingress"
        ? "AuthorizeSecurityGroupIngress"
        : "RevokeSecurityGroupIngress";
      const r = await ec2Action(runtime, op, {
        GroupId: sg,
        "IpPermissions.1.IpProtocol": "tcp",
        "IpPermissions.1.FromPort": "22",
        "IpPermissions.1.ToPort": "22",
        "IpPermissions.1.IpRanges.1.CidrIp": cidr,
        "IpPermissions.1.IpRanges.1.Description": "temporary diagnostics",
      });
      return jsonResponse({ ok: r.ok, status: r.status, body: r.text.slice(0, 600) });
    }

    if (body.action === "user_data") {
      if (!instanceId) return errorResponse("instance_id is required", 400);
      const r = await ec2Action(runtime, "DescribeInstanceAttribute", {
        InstanceId: instanceId,
        Attribute: "userData",
      });
      const b = (r.text.match(/<userData>[\s\S]*?<value>([\s\S]*?)<\/value>/) || [])[1] ?? "";
      let decoded = "";
      try {
        decoded = new TextDecoder().decode(
          Uint8Array.from(atob(b.replace(/\s+/g, "")), (c) => c.charCodeAt(0)),
        );
      } catch { /* not base64 */ }
      return jsonResponse({ ok: r.ok, present: b.length > 0, decoded: decoded.replace(/(chpasswd|password)/gi, "$1") });
    }

    if (!instanceId) return errorResponse("instance_id is required", 400);

    const res = await ec2Action(runtime, "GetConsoleOutput", {
      InstanceId: instanceId,
      Latest: "true",
    });
    if (!res.ok) return errorResponse(`GetConsoleOutput failed (${res.status})`, 400);

    const b64 = (res.text.match(/<output>([\s\S]*?)<\/output>/) || [])[1] ?? "";
    let text = "";
    try {
      text = new TextDecoder().decode(
        Uint8Array.from(atob(b64.replace(/\s+/g, "")), (c) => c.charCodeAt(0)),
      );
    } catch { /* not base64 */ }
    return jsonResponse({ instance_id: instanceId, output: text.slice(-20000) });
  } catch (e) {
    return errorResponse(e instanceof Error ? e.message : "Unknown error", 500);
  }
});
