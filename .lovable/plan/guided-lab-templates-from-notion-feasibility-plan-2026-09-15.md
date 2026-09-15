# Guided Lab Templates from Notion — Feasibility & Plan

## Verdict

Feasible. Instructors author a lab guide as a Notion page, the platform imports
it once when the template is published, validates it against a fixed format, and
learners see the steps both on the template page and beside the live lab.

Confirmed decisions: each instructor connects their own Notion workspace;
content is imported on publish (not fetched live); guides show in both places;
publishing is blocked until the page matches the required format.

## What is possible today

- Notion allows each user to connect their own workspace and share only the
  pages they choose. Nothing else in their Notion is reachable.
- Notion returns a page as structured blocks (headings, paragraphs, lists, code,
  callouts, images, toggles), so a required format can be checked reliably.
- The platform already has an access-template detail screen with tabs and a lab
  session screen, so a "Guide" tab and a step panel fit the existing shape.

## Known limits (worth saying up front)

- Only pages the instructor explicitly shares during connection are readable.
- Very deep or unusual Notion blocks (synced blocks, embeds, databases inside a
  page, Notion-hosted file links) are either flattened to plain text or skipped.
  Images hosted by Notion expire, so imported images are copied into platform
  storage.
- Because content is imported on publish, edits in Notion do not appear until an
  admin re-imports. The Guide tab will show "last imported" and a Re-import
  button.
- Notion access is per instructor: if that person disconnects, already imported
  guides keep working — only future imports need a reconnect.

## Required page format

The Notion page must contain these headings, in any order, spelled exactly:

```text
Title            (the Notion page title)
Objective        one short paragraph
Duration         a number of minutes
Prerequisites    bulleted list
Steps            numbered list; each item may hold text, code, image, note
Validation       bulleted list of "how you know it worked" checks
Cleanup          bulleted list
```

Optional: `Difficulty`, `Provider`, `Tags`, `Reference links`.

Import shows a validation report: each missing or malformed section is listed in
plain language, and Publish stays blocked until they are fixed.

## Phases

### Phase 1 — Connect Notion (per instructor)
Register the Notion app-user connector, add a Connect Notion button in Settings,
store each user's connection securely server-side, plus Disconnect and Reconnect
states.

### Phase 2 — Store guides
New tables for the imported guide and its steps, linked to an access template or
a VM lab template, with admin/instructor write access and read access for
learners entitled to that template.

### Phase 3 — Import and validate
Admin picks a page from their shared Notion pages (search), previews the parsed
result, sees the validation report, and saves. Images are copied into storage.

### Phase 4 — Publish gate
The existing publish readiness check gains one more blocker: a template flagged
as "guided" cannot publish without a valid imported guide.

### Phase 5 — Learner experience
- Template detail page: a Guide tab with objective, duration, prerequisites and
  the full step list, readable before launching.
- Lab session: a collapsible step-by-step side panel with step numbers, copy
  buttons on commands, and per-step "done" ticks saved for that session.

### Phase 6 — Admin visibility
Guide column in the catalogue (imported / missing / stale), re-import action,
and import events in the existing audit log.

## Technical notes

- Connector: Notion **App User Connector** (`notion`, no scopes). Each learner's
  and instructor's calls run through the connector gateway from edge functions;
  a per-user connection key is stored encrypted in `app_user_connections`.
- New edge function `notion-guide` with actions `search`, `preview`, `import`,
  `disconnect`; uses `POST /v1/search` and `GET /v1/blocks/{id}/children`
  (paginated) with `Notion-Version: 2025-09-03`.
- New tables `lab_guides` (template_id, source_page_id, title, objective,
  duration_min, prerequisites jsonb, validation jsonb, cleanup jsonb, status,
  imported_by, imported_at) and `lab_guide_steps` (guide_id, position, heading,
  body jsonb, command text, image_path). RLS: admin/instructor manage; learners
  read when entitled to the template.
- Parser + validator live in `src/lib/lab-guide-format.ts` (shared shape) with
  the server-side copy under `supabase/functions/_shared/`, covered by unit
  tests like the existing binding-wizard tests.
- Publish gate extends `publishReadinessBlockers` / `evaluateTemplateReadiness`
  with a `guide` blocker.
- Step panel reuses the existing session layout in `LabSession.tsx`; progress
  ticks stored as session events.

## Effort

Phases 1-3 are the bulk of the work; 4-6 are small once the data model exists.
I would ship 1-3 first, confirm an import against a real page, then continue.
