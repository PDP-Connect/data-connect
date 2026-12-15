# Onboarding paint

The sand painting behind the opening of the product site, in four files: `light.webp` and `dark.webp` (wide), `phone-light.webp` and `phone-dark.webp` (portrait). 324 KB in total.

One copy, imported from here:

- The site: `apps/site/src/styles/site-tokens.css` (`--site-paint-image`).
- The app may import the same files for its first-run screen. They are not part of the shared brand package, so nothing that ships that package carries them.

How they were made, and the measured colour limits they keep: `apps/site/public/paint/MAKING.md`. Do not edit a file here by hand; remake it by that recipe.
