// Guided lab guide format — server copy of the contract in
// `src/lib/lab-guide-format.ts`, plus the Notion block parser.
//
// The parser is deliberately forgiving about *how* people write Notion pages
// (heading level, trailing colons, bold text) and strict about *which*
// sections must exist — that strictness is what makes a guide safe to publish
// alongside a running lab.

export interface GuideStepDraft {
  position: number;
  heading: string | null;
  body: string[];
  command: string | null;
  note: string | null;
  image_url: string | null;
}

export interface GuideReferenceLink { label: string; url: string }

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

export interface GuideIssue { field: string; message: string }

const MAX_DURATION_MIN = 8 * 60;
const isBlank = (v: string | null | undefined) => !v || !v.trim();

export function validateGuide(draft: Partial<GuideDraft> | null | undefined): GuideIssue[] {
  const issues: GuideIssue[] = [];
  if (!draft) return [{ field: "guide", message: "No guide has been imported for this lab yet." }];

  if (isBlank(draft.title)) issues.push({ field: "title", message: "The page needs a title." });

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
  } else if (!Number.isInteger(duration) || duration <= 0) {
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
      const hasContent = step.body.some((l) => !isBlank(l)) || !isBlank(step.command) || !isBlank(step.image_url);
      if (!hasContent) issues.push({ field: `steps.${index}`, message: `Step ${index + 1} is empty — add the instruction text.` });
    });
  }

  if (!draft.validation?.length) {
    issues.push({ field: "validation", message: "Add a \u201cValidation\u201d heading listing how the learner knows the lab worked." });
  }
  if (!draft.cleanup?.length) {
    issues.push({ field: "cleanup", message: "Add a \u201cCleanup\u201d heading listing what the learner should remove or shut down at the end." });
  }
  for (const link of draft.reference_links ?? []) {
    if (!/^https?:\/\//i.test(link.url ?? "")) {
      issues.push({ field: "reference_links", message: `Reference link \u201c${link.label || link.url}\u201d must be a full http(s) address.` });
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Notion parsing
// ---------------------------------------------------------------------------

// deno-lint-ignore no-explicit-any
type Block = any;

const richText = (rt: Block[] | undefined): string =>
  (rt ?? []).map((t) => t?.plain_text ?? "").join("").trim();

const blockText = (block: Block): string => {
  const body = block?.[block?.type];
  return richText(body?.rich_text);
};

const HEADING_TYPES = new Set(["heading_1", "heading_2", "heading_3"]);

const SECTION_ALIASES: Record<string, string> = {
  objective: "objective",
  objectives: "objective",
  goal: "objective",
  duration: "duration",
  "estimated duration": "duration",
  time: "duration",
  prerequisite: "prerequisites",
  prerequisites: "prerequisites",
  step: "steps",
  steps: "steps",
  instructions: "steps",
  validation: "validation",
  verify: "validation",
  verification: "validation",
  cleanup: "cleanup",
  "clean up": "cleanup",
  teardown: "cleanup",
  difficulty: "difficulty",
  provider: "provider",
  tags: "tags",
  "reference links": "reference_links",
  references: "reference_links",
};

const normaliseHeading = (text: string) =>
  text.replace(/[:：]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

const sectionKeyFor = (text: string): string | null => SECTION_ALIASES[normaliseHeading(text)] ?? null;

const imageUrl = (block: Block): string | null => {
  if (block?.type !== "image") return null;
  const img = block.image;
  return img?.type === "external" ? (img.external?.url ?? null) : (img?.file?.url ?? null);
};

const parseDuration = (lines: string[]): number | null => {
  for (const line of lines) {
    const hours = line.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/i);
    const mins = line.match(/(\d+)\s*(?:m|min|mins|minute|minutes)?\b/);
    if (hours) return Math.round(parseFloat(hours[1]) * 60);
    if (mins) return parseInt(mins[1], 10);
  }
  return null;
};

const listLines = (blocks: Block[]): string[] =>
  blocks
    .filter((b) => ["bulleted_list_item", "numbered_list_item", "to_do", "paragraph"].includes(b?.type))
    .map(blockText)
    .filter((t) => t.length > 0);

const linkLines = (blocks: Block[]): GuideReferenceLink[] => {
  const out: GuideReferenceLink[] = [];
  for (const block of blocks) {
    const rt = block?.[block?.type]?.rich_text ?? [];
    for (const token of rt) {
      const url = token?.href ?? token?.text?.link?.url;
      if (url) out.push({ label: (token.plain_text ?? url).trim(), url });
    }
    const text = blockText(block);
    const bare = text.match(/https?:\/\/\S+/g);
    if (bare && !rt.some((t: Block) => t?.href)) {
      for (const url of bare) out.push({ label: text.replace(url, "").trim() || url, url });
    }
  }
  return out;
};

/**
 * Turns the page title plus its top-level blocks (with `children` resolved on
 * numbered list items) into a guide draft.
 */
export function parseNotionPage(title: string, blocks: Block[]): GuideDraft {
  const sections = new Map<string, Block[]>();
  let current: string | null = null;

  for (const block of blocks) {
    if (HEADING_TYPES.has(block?.type)) {
      const key = sectionKeyFor(blockText(block));
      current = key;
      if (key && !sections.has(key)) sections.set(key, []);
      continue;
    }
    if (!current) continue;
    sections.get(current)!.push(block);
  }

  const get = (key: string) => sections.get(key) ?? [];

  const objectiveLines = get("objective").map(blockText).filter(Boolean);
  const steps = parseSteps(get("steps"));

  return {
    title: title.trim(),
    objective: objectiveLines.join(" ").trim() || null,
    duration_min: parseDuration(get("duration").map(blockText).filter(Boolean)),
    difficulty: get("difficulty").map(blockText).filter(Boolean)[0] ?? null,
    prerequisites: listLines(get("prerequisites")),
    steps,
    validation: listLines(get("validation")),
    cleanup: listLines(get("cleanup")),
    reference_links: linkLines(get("reference_links")),
    tags: get("tags")
      .map(blockText)
      .flatMap((line) => line.split(/[,;]/))
      .map((t) => t.trim())
      .filter(Boolean),
  };
}

function parseSteps(blocks: Block[]): GuideStepDraft[] {
  const steps: GuideStepDraft[] = [];

  const attach = (target: GuideStepDraft, block: Block) => {
    switch (block?.type) {
      case "code":
        if (!target.command) target.command = richText(block.code?.rich_text);
        else target.body.push(richText(block.code?.rich_text));
        break;
      case "callout":
      case "quote": {
        const text = blockText(block);
        if (text) target.note = target.note ? `${target.note}\n${text}` : text;
        break;
      }
      case "image": {
        const url = imageUrl(block);
        if (url && !target.image_url) target.image_url = url;
        break;
      }
      default: {
        const text = blockText(block);
        if (text) target.body.push(text);
      }
    }
  };

  for (const block of blocks) {
    if (block?.type === "numbered_list_item") {
      const step: GuideStepDraft = {
        position: steps.length + 1,
        heading: null,
        body: [blockText(block)].filter(Boolean),
        command: null,
        note: null,
        image_url: null,
      };
      for (const child of block.children ?? []) attach(step, child);
      steps.push(step);
      continue;
    }
    // Loose content directly under the Steps heading belongs to the step above.
    const last = steps[steps.length - 1];
    if (last) attach(last, block);
  }

  return steps;
}
