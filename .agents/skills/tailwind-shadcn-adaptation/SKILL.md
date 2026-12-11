---
name: tailwind-shadcn-adaptation
description:
  Adapt ShadCN primitives to design-system tokens. Use when importing or
  normalizing ShadCN components in a UI primitives directory and before creating
  product wrappers.
---

# ShadCN Component Adaptation

When importing a ShadCN component into a UI components directory (for example
`reference-implementation/vendor/operator-ui/src/components/ui/`), apply
these transformations to align with the design system.

## Live token sources

- The console imports its theme in `apps/console/src/app/globals.css`. Brand scales and aliases come from `reference-implementation/vendor/brand/styles/tokens/`.
- Edit `apps/console/src/styles/ink-carbon.css` for console theme values and `apps/console/src/styles/grammar-tokens.css` for console layout and typography roles. The desktop console renders the same styles.
- Server-hosted screens load `reference-implementation/server/hosted-ui-tokens.generated.css`. Regenerate it from the two console token sheets with `npm --prefix reference-implementation run refresh:hosted-ui-tokens`. The native startup, attach, recovery and password pages are separate static assets under `public/`.
- `reference-implementation/vendor/brand/lib/tw-merge.ts` registers the brand scales that need custom class merging. It does not define the CSS values.

## Adapt a primitive

1. Read the live primitive and the token definitions. Reuse existing semantic sizes, colors and spacing. Examples include `text-small`, `text-heading`, `text-muted-foreground`, and `gap-inset` where the component uses the brand inset.
2. When you need a new role, define it in the appropriate source sheet. Update the class-merging configuration only when the new Tailwind scale needs recognition. Refresh the generated server stylesheet if either of its inputs changed.
3. Apply the `tailwind-sort` skill. Keep product-specific semantics and typography in a wrapper according to `shadcn-primitives-wrappers`.
