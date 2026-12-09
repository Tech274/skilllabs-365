/**
 * Admin user administration.
 *
 * Actions (platform admin only):
 *  - create   : create a local platform account with a password + role
 *  - invite   : send an email invitation (pre-assigns the role on signup)
 *  - reset    : send a password-reset email to an existing user
 *  - password : set a new password directly for a user
 */
import { corsHeadersFor, errorResponse, jsonResponse, requireAdmin } from "../_shared/auth.ts";
import { recordAudit } from "../_shared/admin-audit.ts";

const ROLES = ["admin", "instructor", "student", "super_admin", "content_admin", "org_exec", "org_manager"];

function isEmail(v: unknown): v is string {
  return typeof v === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.trim());
}

function passwordProblem(pw: unknown): string | null {
  if (typeof pw !== "string" || pw.length < 10) return "Password must be at least 10 characters.";
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return "Password must contain both letters and numbers.";
  return null;
}

function siteUrl(req: Request): string {
  const origin = req.headers.get("origin");
  if (origin) return origin;
  return Deno.env.get("PUBLIC_SITE_URL") ?? "https://skillhub365.co.in";
}

Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const ctx = await requireAdmin(req);
    if (ctx instanceof Response) return ctx;
    const admin = ctx.supabase;

    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const action = String(body.action ?? "");
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const role = typeof body.role === "string" ? body.role : "student";
    if (body.role !== undefined && !ROLES.includes(role)) return errorResponse("Unknown role", 400);

    if (action === "create") {
      if (!isEmail(email)) return errorResponse("A valid email address is required.", 400);
      const pwProblem = passwordProblem(body.password);
      if (pwProblem) return errorResponse(pwProblem, 400);
      const displayName = typeof body.display_name === "string" && body.display_name.trim()
        ? body.display_name.trim()
        : email.split("@")[0];

      const { data, error } = await admin.auth.admin.createUser({
        email,
        password: String(body.password),
        email_confirm: body.email_confirm !== false,
        user_metadata: { display_name: displayName },
      });
      if (error) {
        const dup = /already/i.test(error.message);
        return errorResponse(dup ? "A user with that email already exists." : error.message, dup ? 409 : 400);
      }
      const newId = data.user!.id;

      // handle_new_user seeds a student role — align it with the requested role.
      await admin.from("user_roles").delete().eq("user_id", newId);
      await admin.from("user_roles").insert({ user_id: newId, role });
      await admin.from("profiles").update({ display_name: displayName, email }).eq("user_id", newId);

      await recordAudit(admin, {
        actorId: ctx.userId, actorType: "user", action: "user.create",
        entityType: "user", entityId: newId, entityLabel: email,
        outcome: "success", changes: { role, email_confirm: body.email_confirm !== false },
      });
      return jsonResponse({ ok: true, user_id: newId, email, role });
    }

    if (action === "invite") {
      if (!isEmail(email)) return errorResponse("A valid email address is required.", 400);
      // Pre-assign the role so the signup trigger picks it up.
      await admin.from("pending_invitations")
        .upsert({ email, role, invited_by: ctx.userId, accepted: false }, { onConflict: "email" });

      const { data, error } = await admin.auth.admin.inviteUserByEmail(email, {
        redirectTo: `${siteUrl(req)}/login`,
        data: { display_name: email.split("@")[0], invited_role: role },
      });
      if (error) {
        await recordAudit(admin, {
          actorId: ctx.userId, actorType: "user", action: "user.invite",
          entityType: "user", entityId: null, entityLabel: email,
          outcome: "failed", changes: { role }, message: error.message,
        });
        return errorResponse(`Invitation saved, but the email could not be sent: ${error.message}`, 502);
      }
      await recordAudit(admin, {
        actorId: ctx.userId, actorType: "user", action: "user.invite",
        entityType: "user", entityId: data?.user?.id ?? null, entityLabel: email,
        outcome: "success", changes: { role },
      });
      return jsonResponse({ ok: true, email, role, invited: true });
    }

    if (action === "reset") {
      if (!isEmail(email)) return errorResponse("A valid email address is required.", 400);
      const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/recover`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: Deno.env.get("SUPABASE_ANON_KEY")!,
        },
        body: JSON.stringify({ email, gotrue_meta_security: {} }),
      });
      const ok = res.ok;
      const detail = ok ? null : await res.text();
      await recordAudit(admin, {
        actorId: ctx.userId, actorType: "user", action: "user.password_reset_email",
        entityType: "user", entityId: typeof body.user_id === "string" ? body.user_id : null, entityLabel: email,
        outcome: ok ? "success" : "failed", changes: {}, message: detail,
      });
      if (!ok) return errorResponse("Unable to send the reset email right now.", 502);
      return jsonResponse({ ok: true, email, sent: true });
    }

    if (action === "password") {
      const userId = typeof body.user_id === "string" ? body.user_id : "";
      if (!userId) return errorResponse("user_id required", 400);
      const pwProblem = passwordProblem(body.password);
      if (pwProblem) return errorResponse(pwProblem, 400);
      const { error } = await admin.auth.admin.updateUserById(userId, { password: String(body.password) });
      if (error) return errorResponse(error.message, 400);
      await recordAudit(admin, {
        actorId: ctx.userId, actorType: "user", action: "user.password_set",
        entityType: "user", entityId: userId, entityLabel: email || userId,
        outcome: "success", changes: {},
      });
      return jsonResponse({ ok: true, user_id: userId });
    }

    return errorResponse(`Unknown action: ${action || "(none)"}`, 400);
  } catch (err) {
    console.error("admin-users error:", err);
    return errorResponse(err instanceof Error ? err.message : "Unknown error", 500);
  }
});
