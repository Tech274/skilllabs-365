/**
 * Persisted learner lab-request context.
 *
 * When a learner tries to generate cloud access and the template bindings are
 * incomplete, we remember the pending request locally. After the administrator
 * fixes the binding, "Try again" — or simply reloading the page — resumes the
 * exact same request instead of making the learner start over.
 */

const KEY = "skilltrack:pending-lab-request";
/** Requests older than this are considered stale and dropped. */
const TTL_MS = 24 * 60 * 60 * 1000;

export interface PendingLabRequest {
  templateId: string;
  templateName?: string | null;
  provider?: string | null;
  /** Fields that blocked the request the last time we checked. */
  blockedFields: string[];
  attempts: number;
  requestedAt: number;
  lastAttemptAt: number;
}

function readAll(): Record<string, PendingLabRequest> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PendingLabRequest>;
    const now = Date.now();
    return Object.fromEntries(
      Object.entries(parsed).filter(([, v]) => v && now - v.requestedAt < TTL_MS),
    );
  } catch {
    return {};
  }
}

function writeAll(all: Record<string, PendingLabRequest>) {
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* storage unavailable (private mode) — resume degrades to manual retry */
  }
}

export function loadPendingLabRequest(templateId: string): PendingLabRequest | null {
  return readAll()[templateId] ?? null;
}

export function savePendingLabRequest(
  templateId: string,
  patch: Partial<Omit<PendingLabRequest, "templateId">>,
): PendingLabRequest {
  const all = readAll();
  const existing = all[templateId];
  const now = Date.now();
  const next: PendingLabRequest = {
    templateId,
    templateName: patch.templateName ?? existing?.templateName ?? null,
    provider: patch.provider ?? existing?.provider ?? null,
    blockedFields: patch.blockedFields ?? existing?.blockedFields ?? [],
    attempts: patch.attempts ?? (existing?.attempts ?? 0) + 1,
    requestedAt: existing?.requestedAt ?? now,
    lastAttemptAt: now,
  };
  all[templateId] = next;
  writeAll(all);
  return next;
}

export function clearPendingLabRequest(templateId: string) {
  const all = readAll();
  if (!(templateId in all)) return;
  delete all[templateId];
  writeAll(all);
}
