---
name: ui-component-audit
description: Audit and refactor React UI components to match DataConnect UI implementation rules (Text component, tokens, Tailwind, naming) and Vercel React/composition guidance. Use when the user asks for a UI audit, React audit, composition review, or to fix UI implementation issues in components.
---

# UI Component Audit (DataConnect)

## Scope

Use this skill to audit or refactor React components to align with:

- `AGENTS.md` (no comment overwrites; do not change styles/classes unless asked)
- Vercel React best practices + composition patterns

## Quick Start (Audit)

1. Read target component(s).
2. Read `AGENTS.md`.
3. List violations by file with terse bullets.
4. If asked to fix, apply minimal diff.

## Primary principle

**Read the component source, understand its API, then apply it correctly.**
Before using any project component (`Text`, `Button`, etc.), read its source
to learn its props, variants, and default values. Do not hard-code assumptions
about component internals — verify them. Do not pass props that match defaults.

## UI Implementation Rules (must enforce)

- Use shared `Text` from `@pdpp/brand-react/text` when it fits. Read `reference-implementation/vendor/brand-react/src/text.tsx` and its variants before changing typography.
- Choose `size` for the typography and `as` for the semantic element. For text links, use `Text as="a"` with the link attributes.
- Use the shared console `Button` from `apps/console/src/app/(console)/components/button.tsx` where appropriate and preserve its focus styles.
- Read the `withIcon` and `withInlineIcon` behavior before laying out text and icons.
- Use typographic ellipsis (`…`) in user-visible UI copy for in-progress/loading/truncated labels (e.g. `Loading…`, `Refreshing…`, `Testing…`), not three periods (`...`).
- Use the typographic apostrophe (`’`) in user-visible copy instead of the straight apostrophe (`'`), as in “Couldn’t load more activity.”
- Do not set `weight` unless the Figma design explicitly shows non-normal weight. Models tend to over-apply `font-medium` and `font-bold` — normal weight is almost always correct.
- No inline styles; use Tailwind classes + tokens.
- **Do not introduce `cn` as a formatting tool.** Use `cn` only when class names are dynamic or need conditional logic. For static classes (even 5-7 of them), prefer a plain string literal `className="..."`. Only group into `cn(...)` arrays when the element has 8+ classes (per Tailwind sort rule) or when classes are extracted into a reusable constant.
- Use tokenized colors (`text-foreground`, `bg-muted`, etc.), not hex.
- Keep color values in the theme sheets imported by `apps/console/src/app/globals.css`. Use semantic tokens in components.
- No palette classes like `text-gray-*`, `bg-slate-*`, etc. Use tokens only.
- Prefer layout spacing via `gap-*`, `space-*`; avoid margins on text.
- Defer to base component styles (padding, radius, borders) unless the UI markup explicitly specifies an override.
- Use semantic radius/color tokens (e.g., `rounded-button`, tokenized color classes) instead of raw Tailwind radius/color classes.
- Icon sizing: use `size-*` for square icons instead of paired `w-*`/`h-*`.
- Icons inside `Button`: do not set explicit icon sizing classes by default. `Button` already sizes nested SVGs via its base styles; only add `size-*` when the design explicitly requires an override.
- Lucide icon imports must end with `Icon` suffix (e.g., `DownloadIcon`).
- For route loading, use the appropriate shared skeleton or `LoadingRegion` from `apps/console/src/app/(console)/components/`. Use a clear pending label for actions.
- Component filenames are kebab-case.

## Typography Notes

- Opt into `smartQuotes` for editorial text where appropriate. Keep it off for displayed data.
- `Text` derives its default optical sizing from `size`. Read the source before overriding `optical`.
- When introducing new theme tokens, check the custom Tailwind merge in `reference-implementation/vendor/brand/lib/tw-merge.ts`.


## React + Composition Rules

For React architecture, composition patterns, and performance (memoization,
barrel imports, etc.), defer to the **vercel-react-best-practices** and
**vercel-composition-patterns** skills when available. This skill focuses on
UI implementation correctness, not general React guidance.

- Barrel files are a tool, not a default. Follow `vercel-react-best-practices`
  rule 2.1 (anti-barrel by default): prefer direct imports, especially for
  third-party packages.
- Exception: allow tiny, explicit, feature-local curated barrels (no
  `export *`) when they define a stable boundary (for example, section ->
  shared settings components) and reduce fragile relative paths.
- Never create broad catch-all barrels for large folders or app-wide UI
  exports as part of UI audit refactors.

## Fix Workflow (when asked to refactor)

1. Convert inline styles → Tailwind classes + tokens.
2. Use the shared text component where the existing text and label conventions call for it.
3. Convert raw `<button>` to `Button` and drop custom focus rings.
4. If a file is not kebab-case, flag it and suggest the new name — do not rename automatically. Wait for confirmation before renaming and updating imports.
5. Enforce icon suffix and direct imports.
6. If import ergonomics are poor, prefer alias-based direct imports; only introduce a curated local barrel when it is intentionally tiny and boundary-scoped.
7. For icon + text rows, use `Text` with `withIcon`; remove manual layout classes where possible.
8. Add `type="button"` to non-submit buttons.
9. Verify null-safe rendering for optional fields.
10. Run lints for touched files.

## Output Format

Group findings by current file path. Give the line, the issue and the proposed fix.

## Notes

- Do not overwrite comments.
- Do not change styles/classes unless user asks for refactor.

## Structural refactor guardrails

- If the intended change is structural or ownership-only, treat existing spacing, headings, wrapper structure, and class rhythm as part of the contract.
- Do not "clean up" layout wrappers or heading structure unless the visual change is intentional and reviewed.
- In tabbed UIs, do not repeat the active tab label as a second visible heading below the tabs. Keep the visible title in the tab label; use an sr-only route heading if semantic structure still requires an `h1`.
