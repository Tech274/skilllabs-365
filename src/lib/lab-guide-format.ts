/**
 * Guided lab guide format — shared shape + validation.
 *
 * A guide is authored as a Notion page and imported into the platform. The
 * format is strict on purpose: a template flagged as "guided" cannot be
 * published until every required section is present and well formed, so
 * learners never open a half-written guide next to a running lab.
 *
 * The server keeps its own copy of this contract in
 * `supabase/functions/_shared/lab-guide-format.ts` (same rules, plus the Notion
 * block parser). Keep the two in sync when the format changes.
 */

export interface GuideStepDraft {
  position: number;
  heading: string | null;
  /** Paragraph lines of the step, in order. */
  body: string[];
  /** A single command block the learner can copy. */
  command: string | null;
  note: string | null;
  image_url: string | null;
}

export interface GuideReferenceLink {
  label: string;
  url: string;
}

export interface GuideDraft {
  title: string;
  objective: string | null;
  duration_min: number | null;
  difficulty: string | null;
  prerequisites: string[];
  steps: GuideStepDraft[];
  validation: string[];
  cleanup: string[];
  reference_links: GuideReferenceLink[];
  tags: string[];
}

export interface GuideIssue {
  field: string;
  message: string;
}

/** Headings the Notion page must carry, in the learner-facing wording. */
export const REQUIRED_SECTIONS = [
  "Objective",
  "Duration",
  "Prerequisites",
  "Steps",
  "Validation",
  "Cleanup",
] as const;

export const OPTIONAL_SECTIONS = ["Difficulty", "Provider", "Tags", "Reference links"] as const;

const MAX_DURATION_MIN = 8 * 60;

const isBlank = (value: string | null | undefined) => !value || !value.trim();

/**
 * Plain-language problems that block publishing. An empty array means the page
 * matches the required format.
 */
export function validateGuide(draft: Partial<GuideDraft> | null | undefined): GuideIssue[] {
  const issues: GuideIssue[] = [];
  if (!draft) {
    return [{ field: "guide", message: "No guide has been imported for this lab yet." }];
  }

  if (isBlank(draft.title)) {
    issues.push({ field: "title", message: "The page needs a title." });
  }

  if (isBlank(draft.objective)) {
    issues.push({
      field: "objective",
      message: "Add an \u201cObjective\u201d heading with one short paragraph describing what the learner will achieve.",
    });
  }

  const duration = draft.duration_min;
  if (duration === null || duration === undefined) {
    issues.push({
      field: "duration_min",
      message: "Add a \u201cDuration\u201d heading followed by the number of minutes the lab takes.",
    });
  } else if (!Number.isFinite(duration) || !Number.isInteger(duration) || duration <= 0) {
    issues.push({ field: "duration_min", message: "Duration must be a whole number of minutes greater than zero." });
  } else if (duration > MAX_DURATION_MIN) {
    issues.push({ field: "duration_min", message: `Duration looks wrong: ${duration} minutes is longer than eight hours.` });
  }

  if (!draft.prerequisites?.length) {
    issues.push({
      field: "prerequisites",
      message: "Add a \u201cPrerequisites\u201d heading with a bulleted list. Use \u201cNone\u201d if there are no prerequisites.",
    });
  }

  const steps = draft.steps ?? [];
  if (!steps.length) {
    issues.push({ field: "steps", message: "Add a \u201cSteps\u201d heading with a numbered list of at least one step." });
  } else {
    steps.forEach((step, index) => {
      const hasContent = step.body.some((line) => !isBlank(line)) || !isBlank(step.command) || !isBlank(step.image_url);
      if (!hasContent) {
        issues.push({ field: `steps.${index}`, message: `Step ${index + 1} is empty — add the instruction text.` });
      }
    });
    const positions = steps.map((s) => s.position);
    const expected = steps.map((_, i) => i + 1);
    if (positions.join(",") !== expected.join(",")) {
      issues.push({ field: "steps", message: "Steps must be numbered consecutively starting at 1." });
    }
  }

  if (!draft.validation?.length) {
    issues.push({
      field: "validation",
      message: "Add a \u201cValidation\u201d heading listing how the learner knows the lab worked.",
    });
  }

  if (!draft.cleanup?.length) {
    issues.push({
      field: "cleanup",
      message: "Add a \u201cCleanup\u201d heading listing what the learner should remove or shut down at the end.",
    });
  }

  for (const link of draft.reference_links ?? []) {
    if (!/^https?:\/\//i.test(link.url ?? "")) {
      issues.push({ field: "reference_links", message: `Reference link \u201c${link.label || link.url}\u201d must be a full http(s) address.` });
    }
  }

  return issues;
}

export const guideIsValid = (draft: Partial<GuideDraft> | null | undefined) => validateGuide(draft).length === 0;

/** Human-readable summary of the expected page layout, shown in the import dialog. */
export const GUIDE_FORMAT_HINT = [
  "Objective — one short paragraph",
  "Duration — a number of minutes",
  "Prerequisites — bulleted list",
  "Steps — numbered list (text, code, image or note per step)",
  "Validation — bulleted list of checks",
  "Cleanup — bulleted list",
].join("\n");
