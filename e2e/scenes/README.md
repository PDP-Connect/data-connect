# scenes: every console state on demand

`scenes` puts the console into a named state and photographs it. Each scene starts a fresh
reference server on SQLite and the production console build, then does what an owner would do:
add sources, answer a security code, press Sync now, let the scheduler run, pause, disconnect.
A scene connector supplies each run's protocol messages, so the runtime, its validators and the
server build every answer. Nothing in the shipped app changes. A scene clock (`clock.mjs`) moves
time for runs on past days. A state oracle runs the console's own status function on what the
server sends, so the manifest records the real `SourceStatusRow` of each source.

## Commands

Run from the repository root. Output is JSON when stdout is not a terminal; `--human` forces text.

| Command | Example |
|---|---|
| `list` | `npm --prefix e2e run -s scenes -- list` (id, title, journey, states, pages, `seededBy`) |
| `states` | `npm --prefix e2e run -s scenes -- states` (each state member and its scenes; exit 1 on gaps) |
| `doctor` | `npm --prefix e2e run -s scenes -- doctor --build` (workspace builds, console build, Chromium, ports) |
| `serve` | `npm --prefix e2e run -s scenes -- serve first-sync-running` (prints URL and password file; Ctrl-C stops) |
| `shoot` | `npm --prefix e2e run -s scenes -- shoot --scene row-10-paused --size phone --theme dark --loading --out ~/.tmp/x` |
| `check` | `npm --prefix e2e run -s scenes -- check --manifest ~/.tmp/x/manifest.json --min-severity medium` |

`shoot` flags: `--scene a,b`, `--page <regex>`, `--size phone,desktop`, `--theme light,dark`,
`--loading` (also photographs the loading screen by holding server answers), `--jobs N`,
`--out dir` (default `~/.tmp/dc-design/scenes/out`), `--code <checkout>` (another checkout's console
and server, for example old code). It writes `manifest.json` (one record per shot: picture, text,
accessibility tree, console errors, checks, observed state, seed ids), `journeys.json` and `index.html`.

Exit codes: 0 ok; 1 findings or uncovered states; 2 usage; 3 environment (build, ports 18700-18749,
Chromium); 4 a scene failed against the server (a validator rejected it, its `expect` text is
missing, or its declared row differs from the observed row). Errors go to stderr as
`{"error":{"code","message","hint"}}`; the hint is the next command to run.

## Add a scene

1. Add it to a file in `scenes/` with the builders in `scenes/kit.ts`, for example
   `sourceRow("row-10-paused", "Steam: paused", [steam("a", steamRun(2)), { on: "a", owner: "pause" }], "Paused")`.
   Steps are typed in `scene-types.ts`. Run messages are the connector protocol's `EmittedMessage`.
   Use real shipped manifests (`reference-implementation/test/fixtures/shipped-manifests/connectors`).
2. List the scene in `scenes/index.ts`. Its id becomes a `SceneId`.
3. Add it to the state it shows in `coverage.ts`.
4. Run `shoot --scene <id> --size phone --theme light` and read `observed` and `expect` in the
   manifest. A `store` or `uninstall` step marks the scene `seededBy: "store"`; use one only when no
   owner or runtime path reaches the state, and say why.

Data in scenes is invented. Scenes recorded from a real instance stay outside the repository.

## Add a typed table

In `coverage.ts`, add `TypeName: { member: ["scene-id"], other: { none: "why no scene reaches it" } }
satisfies Record<TheUnion, Entry>`. A new member with no entry fails `types:check` through
`apps/console/src/app/(console)/scene-coverage.test.ts`, which also fails on an empty list.

## Tests

`node --import tsx --test e2e/scenes/checks.test.ts` proves each check on a page made to break it
and on a clean page.

## Limits

- The connector catalog needs `ghcr.io`, so "updates ready" and the add-a-source flow are not
  reachable yet. The remote-browser helper needs a fake browser-surface allocator (stage E).
- SQLite `datetime('now')` defaults read real time, not the scene clock.
- Only static-secret connectors can be added by a scene today.
