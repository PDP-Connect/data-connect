<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## The page's words and look

The words and the look of dataconnectapp.com belong to the DataConnect design lead. Do not change either to make a page more careful, to explain a limit or to
follow a fact elsewhere: send the fact to the design lead, who decides whether and how the page says it.

- No hedges, apologies, small print or "not tested yet". Leave out what is not true; never explain what is not proven.
- Released and preview data sources both count, from the catalog. Never type a number.
- One calm line under the download button.

`src/app/product-words.test.ts` compares the page with `approved.json` and fails on any change. Only the design lead writes that file, after seeing the page on a
phone and a wide screen in both themes: `SITE_APPROVED_BY_DESIGN_LEAD=1 pnpm --dir apps/site test`.
