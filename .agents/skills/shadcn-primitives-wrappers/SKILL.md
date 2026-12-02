---
name: shadcn-primitives-wrappers
description: Establish a two-layer UI model (primitives vs product wrappers) for ShadCN components. Use when importing or modifying ShadCN components, deciding whether to adapt primitives or create wrappers, or when aligning typography/tokens with the design system.
---

# ShadCN Primitives + Product Wrappers

## Intent

Reuse the shared, token-normalized primitives from `@pdpp/operator-ui`. Keep product wrappers with their console feature, or under `apps/console/src/app/(console)/components/` when shared across console routes.

## Touch vs wrap

Touch the primitive when:

- It uses non-system tokens (`text-sm`, `rounded-md`, `gap-4`, default ShadCN colors).
- It is reused widely and needs consistent defaults.
- Fixing it once prevents repeated call-site overrides.

Wrap the primitive when:

- You need semantic intent (eyebrow, label, badge copy, product defaults).
- Typography should use the shared `Text` from `@pdpp/brand-react/text`.
- The component is a composed pattern (Badge + Text, Button + Icon + Label).

## Workflow

1. Find the shared primitive or add it to the shared operator UI package.
2. Normalize tokens using `tailwind-shadcn-adaptation` (typography/spacing/radius) and class sorting.
3. Keep primitives agnostic: layout, shape, state, interaction only. No product semantics.
4. Add a wrapper alongside its console consumers:
   - Compose the primitive with the shared `Text` where appropriate.
   - Use `asChild`/Slot patterns to avoid coupling.
   - Provide opinionated defaults for product usage.

## Cross-skill handoff

- If you're adapting a new primitive, read `tailwind-shadcn-adaptation` first.
- If you see repeated typography overrides in call sites, create a wrapper here.

## Anti-patterns

- Adding typography intent props to `ui` primitives.
- Fixing typography in multiple call sites instead of a wrapper.
- Mixing product semantics into a shared primitive.

## Example

The console re-exports the shared `Badge` from `apps/console/src/components/ui/badge.tsx`.
