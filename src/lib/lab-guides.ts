/**
 * Guided lab content — client-side data access.
 *
 * Guides are imported from Notion by an instructor and stored on the platform,
 * so learners read them from our database (never from Notion at runtime).
 */
import { supabase } from "@/integrations/supabase/client";
import { readFunctionErrorPayload } from "@/lib/function-error";
import type { GuideIssue, GuideReferenceLink } from "@/lib/lab-guide-format";

export interface LabGuide {
  id: string;
  access_template_id: string | null;
  lab_template_id: string | null;
  source_page_id: string | null;
  source_page_url: string | null;
  title: string;
  objective: string | null;
  duration_min: number | null;
  difficulty: string | null;
  prerequisites: string[];
  validation: string[];
  cleanup: string[];
  reference_links: GuideReferenceLink[];
  tags: string[];
  status: "draft" | "published" | "archived";
  validation_report: GuideIssue[];
  imported_at: string | null;
  updated_at: string;
}

export interface LabGuideStep {
  id: string;
  position: number;
  heading: string | null;
  body: string[];
  command: string | null;
  note: string | null;
  image_path: string | null;
}

export interface LabGuideBundle {
  guide: LabGuide;
  steps: LabGuideStep[];
}

const asArray = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toGuide = (row: any): LabGuide => ({
  ...row,
  prerequisites: asArray<string>(row.prerequisites),
  validation: asArray<string>(row.validation),
  cleanup: asArray<string>(row.cleanup),
  reference_links: asArray<GuideReferenceLink>(row.reference_links),
  tags: asArray<string>(row.tags),
  validation_report: asArray<GuideIssue>(row.validation_report),
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toStep = (row: any): LabGuideStep => ({ ...row, body: asArray<string>(row.body) });

export async function fetchGuide(target: {
  accessTemplateId?: string | null;
  labTemplateId?: string | null;
}): Promise<LabGuideBundle | null> {
  let query = supabase.from("lab_guides").select("*").limit(1);
  if (target.accessTemplateId) query = query.eq("access_template_id", target.accessTemplateId);
  else if (target.labTemplateId) query = query.eq("lab_template_id", target.labTemplateId);
  else return null;

  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  if (!data) return null;

  const { data: steps, error: stepError } = await supabase
    .from("lab_guide_steps")
    .select("*")
    .eq("guide_id", data.id)
    .order("position", { ascending: true });
  if (stepError) throw stepError;

  return { guide: toGuide(data), steps: (steps ?? []).map(toStep) };
}

/** Guide images live in a private bucket; resolve a short-lived viewing link. */
export async function signGuideImage(path: string): Promise<string | null> {
  const { data, error } = await supabase.storage.from("lab-guides").createSignedUrl(path, 60 * 60);
  if (error) return null;
  return data?.signedUrl ?? null;
}

export async function setGuideStatus(guideId: string, status: LabGuide["status"]) {
  const { error } = await supabase.from("lab_guides").update({ status }).eq("id", guideId);
  if (error) throw error;
}

export async function deleteGuide(guideId: string) {
  const { error } = await supabase.from("lab_guides").delete().eq("id", guideId);
  if (error) throw error;
}

export interface NotionPageSummary {
  id: string;
  title: string;
  url: string | null;
  last_edited_time: string | null;
}

export class NotionGuideError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

async function invokeNotionGuide<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("notion-guide", { body });
  if (error) {
    const payload = await readFunctionErrorPayload(error, data);
    const code = payload?.error;
    const friendly =
      code === "NOTION_NOT_CONFIGURED"
        ? "Notion importing is not switched on for this workspace yet."
        : code === "NOT_CONNECTED"
          ? "Connect your Notion account first."
          : code === "RECONNECT_REQUIRED"
            ? "Your Notion access needs to be renewed."
            : (payload as { message?: string } | null)?.message ?? payload?.error ?? error.message;
    throw new NotionGuideError(friendly, code);
  }
  return data as T;
}

export const notionStatus = () =>
  invokeNotionGuide<{ configured: boolean; connected: boolean }>({ action: "status" });

export const notionSearch = (query: string) =>
  invokeNotionGuide<{ pages: NotionPageSummary[] }>({ action: "search", query });

export const notionPreview = (pageId: string) =>
  invokeNotionGuide<{ draft: unknown; page_url: string | null; issues: GuideIssue[] }>({
    action: "preview",
    page_id: pageId,
  });

export const notionImport = (pageId: string, target: { accessTemplateId?: string; labTemplateId?: string }) =>
  invokeNotionGuide<{ guide: LabGuide; issues: GuideIssue[]; steps: number }>({
    action: "import",
    page_id: pageId,
    access_template_id: target.accessTemplateId ?? null,
    lab_template_id: target.labTemplateId ?? null,
  });

export const notionDisconnect = () => invokeNotionGuide<{ ok: true }>({ action: "disconnect" });

/** Opens the per-user Notion consent popup and resolves once the key is stored. */
export async function connectNotion(): Promise<void> {
  const popup = window.open("", "notion-oauth", "width=600,height=720");
  if (!popup) throw new Error("Popup blocked. Allow popups for this site and try again.");
  try {
    const { data, error } = await supabase.functions.invoke("app-user-oauth-start", {
      body: { origin: window.location.origin },
    });
    if (error) {
      const payload = await readFunctionErrorPayload(error, data);
      throw new NotionGuideError(
        (payload as { message?: string } | null)?.message ?? payload?.error ?? error.message,
        payload?.error,
      );
    }
    const completion = waitForOAuthCompletion(popup);
    popup.location.href = (data as { authorizationUrl: string }).authorizationUrl;
    await completion;
  } catch (error) {
    popup.close();
    throw error;
  }
}

function waitForOAuthCompletion(popup: Window) {
  return new Promise<void>((resolve, reject) => {
    let poll: number | undefined;
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      if (poll !== undefined) window.clearInterval(poll);
    };
    const onMessage = (event: MessageEvent) => {
      const type = event.data?.type;
      if (
        event.origin !== window.location.origin ||
        event.source !== popup ||
        event.data?.connectorId !== "notion" ||
        (type !== "appUserConnectorOAuthComplete" && type !== "appUserConnectorOAuthFailed")
      ) return;
      cleanup();
      if (type === "appUserConnectorOAuthComplete") {
        resolve();
        return;
      }
      popup.close();
      reject(new Error(event.data?.reason ?? "The Notion connection was not completed."));
    };
    window.addEventListener("message", onMessage);
    poll = window.setInterval(() => {
      if (!popup.closed) return;
      cleanup();
      reject(new Error("The Notion window was closed before the connection finished."));
    }, 500);
  });
}
