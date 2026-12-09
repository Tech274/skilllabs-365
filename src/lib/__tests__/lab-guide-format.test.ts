import { describe, it, expect } from "vitest";
import { validateGuide, guideIsValid, type GuideDraft } from "@/lib/lab-guide-format";

const validDraft = (over: Partial<GuideDraft> = {}): GuideDraft => ({
  title: "Deploy a storage account",
  objective: "Create and secure an Azure storage account.",
  duration_min: 45,
  difficulty: "Beginner",
  prerequisites: ["An active Azure lab session"],
  steps: [
    { position: 1, heading: null, body: ["Open the portal."], command: null, note: null, image_url: null },
    { position: 2, heading: null, body: [], command: "az storage account create", note: null, image_url: null },
  ],
  validation: ["The storage account shows as Succeeded."],
  cleanup: ["Delete the resource group."],
  reference_links: [{ label: "Docs", url: "https://learn.microsoft.com" }],
  tags: ["azure"],
  ...over,
});

describe("validateGuide", () => {
  it("accepts a fully formed guide", () => {
    expect(validateGuide(validDraft())).toEqual([]);
    expect(guideIsValid(validDraft())).toBe(true);
  });

  it("reports a missing guide in learner-facing language", () => {
    expect(validateGuide(null)).toEqual([
      { field: "guide", message: "No guide has been imported for this lab yet." },
    ]);
  });

  it("flags every missing required section at once", () => {
    const fields = validateGuide({ title: "T", steps: [], reference_links: [] }).map((i) => i.field).sort();
    expect(fields).toEqual(["cleanup", "duration_min", "objective", "prerequisites", "steps", "validation"]);
  });

  it("rejects a non-numeric or absurd duration", () => {
    expect(validateGuide(validDraft({ duration_min: 0 }))[0].field).toBe("duration_min");
    expect(validateGuide(validDraft({ duration_min: 900 }))[0].field).toBe("duration_min");
  });

  it("rejects an empty step", () => {
    const draft = validDraft({
      steps: [{ position: 1, heading: null, body: [" "], command: null, note: null, image_url: null }],
    });
    expect(validateGuide(draft)).toEqual([{ field: "steps.0", message: "Step 1 is empty — add the instruction text." }]);
  });

  it("rejects steps that are not numbered consecutively", () => {
    const draft = validDraft({
      steps: [
        { position: 1, heading: null, body: ["a"], command: null, note: null, image_url: null },
        { position: 3, heading: null, body: ["b"], command: null, note: null, image_url: null },
      ],
    });
    expect(validateGuide(draft).map((i) => i.field)).toContain("steps");
  });

  it("rejects reference links that are not full web addresses", () => {
    const draft = validDraft({ reference_links: [{ label: "Docs", url: "learn.microsoft.com" }] });
    expect(validateGuide(draft)[0].field).toBe("reference_links");
  });
});
