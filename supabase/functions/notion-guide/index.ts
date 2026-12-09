// Guided lab content: search the instructor's Notion pages, preview how a page
// parses into the strict guide format, and import it against a lab template.
//
// Every Notion call runs through the Lovable connector gateway with the
// signed-in user's own per-user connection key — never a shared workspace one.
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { appUserReconnectRequired, callAsAppUser, disconnectAppUser } from "../_shared/appUserConnector.ts";
import { deleteConnectionForUser, getConnectionKeyForUser } from "../_shared/appUserConnections.ts";
import { parseNotionPage, validateGuide, type GuideDraft } from "../_shared/lab-guide-format.ts";
import { recordAudit } from "../_shared/admin-audit.ts";

const GATEWAY_BASE_URL = "https://connector-gateway.lovable.dev";
const CONNECTOR_ID = "notion";
const NOTION_VERSION = "2025-09-03";
const GUIDE_BUCKET = "lab-guides";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

// deno-lint-ignore no-explicit-any
type Json = any;

const notion = async (key: string, path: string, init?: RequestInit) =>
  callAsAppUser({
    gatewayBaseUrl: GATEWAY_BASE_URL,
    connectionAPIKey: key,
    connectorId: CONNECTOR_ID,
    path,
    init: {
      ...init,
      headers: { "Content-Type": "application/json", "Notion-Version": NOTION_VERSION, ...(init?.headers ?? {}) },
    },
  });

class ReconnectNeeded extends Error {}

async function readNotion(key: string, path: string, init?: RequestInit): Promise<Json> {
  const res = await notion(key, path, init);
  if (await appUserReconnectRequired(res)) throw new ReconnectNeeded("reconnect");
  if (!res.ok) {
    const details = await res.text();
    console.error(`Notion call failed [${res.status}] ${path}: ${details}`);
    throw new Error(`Notion request failed (${res.status}): ${details.slice(0, 400)}`);
  }
  return await res.json();
}

const pageTitle = (page: Json): string => {
  const props = page?.properties ?? {};
  for (const value of Object.values<Json>(props)) {
    if (value?.type === "title") {
      const text = (value.title ?? []).map((t: Json) => t?.plain_text ?? "").join("").trim();
      if (text) return text;
    }
  }
  return "Untitled";
};

async function fetchChildren(key: string, blockId: string): Promise<Json[]> {
  const out: Json[] = [];
  let cursor: string | undefined;
  do {
    const qs = new URLSearchParams({ page_size: "100" });
    if (cursor) qs.set("start_cursor", cursor);
    const data = await readNotion(key, `/v1/blocks/${blockId}/children?${qs.toString()}`);
    out.push(...(data.results ?? []));
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return out;
}

/** Copies a Notion-hosted image into platform storage — Notion URLs expire. */
async function persistImage(admin: Json, url: string, guideKey: string, index: number): Promise<string | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const type = res.headers.get("content-type") ?? "image/png";
    const ext = type.includes("jpeg") ? "jpg" : type.includes("gif") ? "gif" : type.includes("webp") ? "webp" : "png";
    const path = `${guideKey}/step-${index}.${ext}`;
    const bytes = new Uint8Array(await res.arrayBuffer());
    const { error } = await admin.storage.from(GUIDE_BUCKET).upload(path, bytes, { contentType: type, upsert: true });
    if (error) {
      console.error("guide image upload failed:", error.message);
      return null;
    }
    // The bucket is private; the app resolves a short-lived signed URL on read.
    return path;
  } catch (error) {
    console.error("guide image copy failed:", error);
    return null;
  }
}

async function buildDraft(key: string, pageId: string): Promise<{ draft: GuideDraft; pageUrl: string | null }> {
  const page = await readNotion(key, `/v1/pages/${pageId}`);
  const blocks = await fetchChildren(key, pageId);

  // One extra level: numbered steps often carry code/image/callout children.
  for (const block of blocks) {
    if (block?.type === "numbered_list_item" && block.has_children) {
      block.children = await fetchChildren(key, block.id);
    }
  }

  return { draft: parseNotionPage(pageTitle(page), blocks), pageUrl: page?.url ?? null };
}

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

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const { data: roles } = await admin.from("user_roles").select("role").eq("user_id", user.id);
    const roleSet = new Set((roles ?? []).map((r: Json) => r.role));
    const isStaff = ["admin", "super_admin", "content_admin", "instructor"].some((r) => roleSet.has(r));
    if (!isStaff) return json({ error: "Only administrators and instructors can manage lab guides." }, 403);

    const payload = await req.json().catch(() => ({}));
    const action = typeof payload?.action === "string" ? payload.action : "";
    const clientConfigured = Boolean(Deno.env.get("NOTION_APP_USER_CONNECTOR_CLIENT_API_KEY"));
    const connectionKey = await getConnectionKeyForUser(user.id, CONNECTOR_ID);

    if (action === "status") {
      return json({ configured: clientConfigured, connected: Boolean(connectionKey) });
    }

    if (!clientConfigured) {
      return json({
        error: "NOTION_NOT_CONFIGURED",
        message: "Notion importing is not switched on for this workspace yet.",
      }, 503);
    }
    if (!connectionKey) return json({ error: "NOT_CONNECTED", message: "Connect your Notion account first." }, 409);

    try {
      if (action === "disconnect") {
        await disconnectAppUser({ gatewayBaseUrl: GATEWAY_BASE_URL, connectionAPIKey: connectionKey, connectorId: CONNECTOR_ID })
          .catch((e) => console.error("gateway disconnect failed:", e));
        await deleteConnectionForUser(user.id, CONNECTOR_ID);
        return json({ ok: true });
      }

      if (action === "search") {
        const query = typeof payload?.query === "string" ? payload.query.slice(0, 200) : "";
        const data = await readNotion(connectionKey, "/v1/search", {
          method: "POST",
          body: JSON.stringify({
            query,
            page_size: 20,
            filter: { property: "object", value: "page" },
          }),
        });
        return json({
          pages: (data.results ?? []).map((p: Json) => ({
            id: p.id,
            title: pageTitle(p),
            url: p.url ?? null,
            last_edited_time: p.last_edited_time ?? null,
          })),
        });
      }

      const pageId = typeof payload?.page_id === "string" ? payload.page_id.trim() : "";
      if (action === "preview" || action === "import") {
        if (!/^[0-9a-fA-F-]{32,40}$/.test(pageId)) return json({ error: "Pick a Notion page first." }, 400);
      }

      if (action === "preview") {
        const { draft, pageUrl } = await buildDraft(connectionKey, pageId);
        return json({ draft, page_url: pageUrl, issues: validateGuide(draft) });
      }

      if (action === "import") {
        const accessTemplateId = payload?.access_template_id ?? null;
        const labTemplateId = payload?.lab_template_id ?? null;
        if (Boolean(accessTemplateId) === Boolean(labTemplateId)) {
          return json({ error: "Pick exactly one lab template to attach the guide to." }, 400);
        }

        const { draft, pageUrl } = await buildDraft(connectionKey, pageId);
        const issues = validateGuide(draft);

        const guideKey = `${accessTemplateId ?? labTemplateId}`;
        const steps = [] as Json[];
        for (const step of draft.steps) {
          const image = step.image_url ? await persistImage(admin, step.image_url, guideKey, step.position) : null;
          steps.push({ ...step, image_path: image });
        }

        const { data: guide, error } = await admin
          .from("lab_guides")
          .upsert({
            access_template_id: accessTemplateId,
            lab_template_id: labTemplateId,
            source: "notion",
            source_page_id: pageId,
            source_page_url: pageUrl,
            title: draft.title || "Untitled guide",
            objective: draft.objective,
            duration_min: draft.duration_min,
            difficulty: draft.difficulty,
            prerequisites: draft.prerequisites,
            validation: draft.validation,
            cleanup: draft.cleanup,
            reference_links: draft.reference_links,
            tags: draft.tags,
            status: issues.length === 0 ? "published" : "draft",
            validation_report: issues,
            imported_by: user.id,
            imported_at: new Date().toISOString(),
          }, { onConflict: accessTemplateId ? "access_template_id" : "lab_template_id" })
          .select()
          .single();
        if (error) throw error;

        await admin.from("lab_guide_steps").delete().eq("guide_id", guide.id);
        if (steps.length) {
          const { error: stepError } = await admin.from("lab_guide_steps").insert(
            steps.map((s: Json) => ({
              guide_id: guide.id,
              position: s.position,
              heading: s.heading,
              body: s.body,
              command: s.command,
              note: s.note,
              image_path: s.image_path,
            })),
          );
          if (stepError) throw stepError;
        }

        await recordAudit(admin, {
          actorId: user.id,
          actorEmail: user.email ?? null,
          actorType: "user",
          action: issues.length === 0 ? "lab_guide.imported" : "lab_guide.imported_with_issues",
          entityType: "lab_guide",
          entityId: guide.id,
          entityLabel: guide.title,
          outcome: issues.length === 0 ? "success" : "blocked",
          changes: { page_id: pageId, steps: steps.length, issues },
          message: issues.length === 0
            ? `Imported ${steps.length} step(s) from Notion.`
            : `Imported with ${issues.length} formatting problem(s); the guide stays unpublished.`,
        }).catch((e) => console.error("audit failed:", e));

        return json({ guide, issues, steps: steps.length });
      }

      return json({ error: `Unknown action: ${action}` }, 400);
    } catch (error) {
      if (error instanceof ReconnectNeeded) {
        return json({ error: "RECONNECT_REQUIRED", message: "Your Notion access needs to be renewed." }, 409);
      }
      throw error;
    }
  } catch (error) {
    console.error("notion-guide failed:", error);
    return json({ error: (error as Error).message }, 500);
  }
});
