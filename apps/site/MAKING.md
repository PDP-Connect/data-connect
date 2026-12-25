# Making and checking the site

## The approval example is the app's page

The frame under "You hold the keys" shows the route `/approval-example`: the app's own approval page, drawn by the console's `ConsentScreen` under a root layout of its own (`src/app/(example)/layout.tsx`) and the console's stylesheet (`(example)/example.css` imports `apps/console/src/app/globals.css` by path). None of the site's CSS reaches it. Two checks keep it that way.

**Two facts about files** (`src/app/example-is-the-apps-page.test.ts`, in `pnpm --dir apps/site test`, so in CI's "test client and console" job). `example.css` holds only the import of the console's stylesheet and `@source` lines, and no site stylesheet is imported by anything under `(example)/`. The example's `<html>` and `<body>` carry what the console's root layout gives them (attributes, class list, the same font objects from `@pdpp/brand/fonts`), apart from the theme; the console's layout cannot be imported (it reads cookies), so the two files are compared, and a change to the console's `<html>` or `<body>` that the example does not follow fails with what to bring over.

**The comparison** (`scripts/compare-example-to-app.mjs`; not in CI, see below). It opens the app's real approval page, from the practice scene `approval-picker-one-unchecked`, and the example from the site's static export, in the same state (the first type of the first source ticked, so the source's box shows the dash; the confirm box not ticked), at 390 px wide, with a mouse and as a touch device, light and dark. It reads the computed style of 36 elements (the page's `<html>` and `<body>`, headings, tick boxes, rows, buttons, the "Technical details" link, the line above the confirm box, the bar) and compares them value by value. Elements whose text differs skip width and height; nothing else is skipped. It exits 1 when any value differs, when an element is missing on either page, or when the pages are not in the same state.

One command, from the repository root, with nothing else running (one scene and one build at a time: ports 18700-18749 must be free, and a package build deletes a `dist` folder other suites read):

```sh
export TEST_TMPDIR=~/.tmp/dc-scenes-scratch      # the scene's data directory goes here, never /tmp
# If there is no Chromium under ~/.cache/ms-playwright: export SCENE_CHROMIUM=/usr/bin/google-chrome
pnpm --dir e2e run -s scenes doctor --build      # once, and after the console changes: the console build the scene serves
pnpm --dir apps/site run compare:example -- --out ~/.tmp/example-compare.json
```

It builds the export (`SITE_PINNED_CATALOG=1 pnpm run build`, which rewrites `apps/site/out`; `--export <dir>` compares an export you already have and skips the build), starts the scene, serves the export on a free port, compares, and stops the scene. About a minute and a half on a fast laptop (the build 40 s). The first line is the result:

```
compared 6748 values (390 wide; mouse and touch; light and dark); differences 0; pages not in the same state 0
```

Each difference is one line: mode, element, the two texts in brackets, the property, and both values. `--out` writes every value read from both pages. If the page is not in the same state, fix that first: no style is meaningful until the two pages show the same ticks.

### Why the comparison is not in CI yet

The scene checks job ("scene checks (scenes 1/3)" to "3/3") already has a browser, the console build and the scene tooling, and runs about 5 minutes after its setup. The comparison would add the site's own build (about 40 s here, more on a runner), a scene served after `shoot` (the job's scenes stop when each is shot), the four browser passes (about 40 s) and, because that job runs only for changes under `apps/console/`, `e2e/` and the other paths in its classify step, a path rule for `apps/site/` so a site change runs it. That is over two minutes on a runner and a change to what triggers a job, so it is left for the repository's owners to accept. The file tests above run on every change to the site already.
