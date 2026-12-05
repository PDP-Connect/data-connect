# scenes: every console state on demand

`scenes` puts the console into a named state and photographs it. Each scene starts a fresh
reference server on SQLite and the production console build, then does what an owner would do:
add sources, answer a security code, press Sync now, let the scheduler run, pause, disconnect.
A scene connector supplies each run's protocol messages, so the runtime, its validators and the
server build every answer. Nothing in the shipped app changes. A scene clock (`clock.mjs`) moves
time for runs on past days. A state oracle runs the console's own status function on what the
server sends, so the manifest records which `SourceStatusRow` the console decided for each source
(`consoleDecided`); what is actually so is in `facts` (below).

Every scene runs in a **world**: each outside dependency of the server has a stand-in with a
**dial** (how it behaves or fails), and the world states its **facts**. The inventory of
dependencies, their seams and dials is [DEPENDENCIES.md](DEPENDENCIES.md).

## Commands

Run from the repository root. Output is JSON when stdout is not a terminal; `--human` forces text.

| Command | Example |
|---|---|
| `list` | `npm --prefix e2e run -s scenes -- list` (id, title, journey, states, pages, `seededBy`) |
| `states` | `npm --prefix e2e run -s scenes -- states` (the four gates: routes, type members, connector kinds, fault variants; exit 1 on a gap) |
| `faults` | `npm --prefix e2e run -s scenes -- faults` (shoots each scene once, reads which dependencies each page touched, writes `generated/faults.json`; `shoot --faults` adds its variants) |
| `doctor` | `npm --prefix e2e run -s scenes -- doctor --build` (workspace builds, console build, Chromium, ports) |
| `serve` | `npm --prefix e2e run -s scenes -- serve first-sync-running` (prints URL and password file; Ctrl-C stops) |
| `shoot` | `npm --prefix e2e run -s scenes -- shoot --scene row-10-paused --size phone --theme dark --loading --out ~/.tmp/x` |
| `check` | `npm --prefix e2e run -s scenes -- check --manifest ~/.tmp/x/manifest.json --min-severity medium` |
| `facts` | `npm --prefix e2e run -s scenes -- facts w1` (a running world), or `facts one-of-each-kind --dial catalogue=down` (starts the world, prints what is so, stops). For judges only |
| `catalogue kinds` | `npm --prefix e2e run -s scenes -- catalogue kinds` (each connector kind and its connectors) |
| `catalogue refresh` | `npm --prefix e2e run -s scenes -- catalogue refresh --from ~/code/data-connectors` (the manifests committed at that checkout's HEAD) |
| `up`, `see`, `act`, `dial`, `trace`, `down`, `ls` | the hands: see "Do a job in a world" below; each takes `--help` |
| `walk` | `npm --prefix e2e run -s scenes -- walk --job update-one --attempts 3 --out ~/.tmp/walks` (a model does a job; see "Walks") |
| `changed` | `npm --prefix e2e run -s scenes -- changed --before ~/.tmp/a/manifest.json --after ~/.tmp/b/manifest.json` (the states a judge must see again: words changed with ids, ports and times folded, picture moved past `--picture-distance`, or new; `judge/changed.ts`) |
| `judge`, `ledger` | `npm --prefix e2e run -s scenes -- judge truth --world one-of-each-kind --out ~/.tmp/judge --run` (see "Judges and the ledger") |
| `switcher` | `npm --prefix e2e run -s scenes -- switcher --port 18749` (a page on this computer's LAN address for a phone: worlds and scenes by page; Open signs in; dials as buttons) |
| `dial` | `npm --prefix e2e run -s scenes -- dial w1 catalogue=down` (a world from `up`), or `dial --world-dir <worldDir from serve> catalogue=down` |

`shoot` flags: `--scene a,b`, `--ci` (the scenes the pull-request job runs, from `ci-scope.ts`), `--page <regex>`, `--size phone,desktop`, `--theme light,dark`,
`--device-scale 2` (double screenshot pixel density),
`--loading` (also photographs the loading screen by holding server answers), `--jobs N`,
`--out dir` (default `~/.tmp/dc-design/scenes/out`), `--code <checkout>` (another checkout's console
and server, for example old code), `--dial name=value` (over the scene's own dials), `--then name=value`
(turn a dial after the steps; a boot dial restarts the server), `--reveal N` (also open, on a fresh
load, each control the page declares as revealing content: a closed `<details>`, `aria-expanded="false"`,
`aria-haspopup`, an unselected tab; at most N per page, one of each repeated kind, the app's menu on a
scene's first page only; `--reveal 0` counts them; see `reveal.ts`). It writes `manifest.json` (one
record per shot: picture, text, accessibility tree, console errors, checks, `consoleDecided`, `dials`,
`facts`, seed ids, the whole page as `see` reads it (`see`), the state's `hash` (words with ids and
clock times folded, and picture), and for an opened control `reveal`, for a page `reveals` (found,
opened, skipped and why)), `facts/<scene>.json`, `journeys.json` and `index.html`.

Every scene runs as a desktop install. `SCENES_SELF_HOSTED=1` (set before `shoot`, `serve` or `up`) starts it as a
server someone else runs instead: no desktop app, so the self-hosted wording shows.

`--scene`, `serve` and `facts` also take the generated worlds: `one-of-each-kind` (one source for each
connector kind, each a version behind the published one, one up to date, one connector installed and
unused) and `household --shape <file>` (example: `world/shapes/household-example.json`; a shape taken
from a real instance stays outside the repository).

## Do a job in a world

A world is a running copy of DataConnect with invented data, on this computer, with no live
outside services. You use it as a person does: look at the screen, press things, type. Run every
command from the repository root as `npm --prefix e2e run -s scenes -- <command>`; below that
prefix is written `scenes`. Add `--human` to read plain text instead of JSON.

1. `scenes up <world>` starts one and prints its `id` (like `w1`) when it is ready and signed in,
   phone size. Worlds: `one-of-each-kind` (one data source of every kind), `household`, or any
   scene from `scenes list`. `--size desktop`, `--signed-out` and `--dial name=value` change it.
2. `scenes see <id>` prints the screen: visible text in reading order (`#` marks headings), each
   control in the text as `[n] name`, then the controls as `n role "name" (state)`, then whether
   the page continues. Only what is on screen now; scroll to see more. A picture it cannot read
   (a photo, the remote browser's screen) shows as a `[a picture … cannot read]` line.
3. `scenes act <id> <action>` does one thing, waits for the page to settle and prints one line
   saying what changed, then the new screen. Actions: `press <n>`, `type <n> <text>`,
   `key <name>` (Enter, Escape, Tab), `scroll down`, `scroll up`, `back`, `open <path>`.
   Numbers mean the controls on the last screen you were shown. If that control is gone or now
   says something else, the command fails with exit 6 (never presses another one): run `see` again.
4. `scenes dial <id> catalogue=down` makes an outside service fail (see `world/dials.ts`); the next
   action meets it.
5. `scenes trace <id> --out file.md` writes every step, failed ones too; `scenes down <id>` stops
   the world; `scenes ls` lists running worlds. A run's trace stays in `~/.tmp/dc-scenes-runs/`.

Rules for a walker: use only `see` and `act`. Do not read `facts` (they are for judges), the
source code or the server. If the screen does not say how to do the job, that is the finding.
Errors are one JSON line on stderr, `{"error":{"code","message","hint"}}`; the hint is the next
command. Exit codes: 0 ok, 2 usage, 3 environment, 5 no such world, 6 control gone, 7 action failed.

Worked example: update the Amazon connector.

```
$ scenes up one-of-each-kind --human
w1 is ready at http://127.0.0.1:18702 (phone, signed in)
$ scenes act w1 open /settings --human        # or press the menu and Settings
navigated to /settings
...
[8] Data source updates 24 available →
$ scenes act w1 press 8 --human
navigated to /settings/packages
...
Amazon | 0.2.27 | [4] Update
$ scenes act w1 press 4 --human
the page changed: "Amazon | 0.2.28"; 1 line gone
$ scenes trace w1 --out ~/.tmp/update.md && scenes down w1
```

## Walks

`scenes walk --job <id> [--world <w>] [--dial k=v] [--attempts 3] [--view text|picture] --out <dir>`
gives a chat model (any OpenAI-compatible endpoint: `SCENES_MODEL_BASE_URL`, `SCENES_MODEL_KEY`,
`SCENES_MODEL`; the key is never printed) the owner's sentence from `jobs/index.ts`, a short persona
and three tools, `see`, `act` and `finish`. Each attempt starts a fresh world. The outcome is the
job's check on facts before and after, never the model's word. Stops: passed, misled (said done,
check failed), gave up, out of steps, out of time, error (model or tool; not a product result). In a
fault world (`--dial catalogue=down`) the outcome is whether the owner was told what is wrong and what
to do, for the truth judge. Each attempt writes `walk.json` (trace, first press against the job's
valid first presses, acts against the shortest verified path, repeats, dead ends, recoveries,
tokens, model and world time apart); each plan a `summary.json` of distributions. `walk --all`
runs every unblocked job in each of its worlds, healthy and with each dependency it uses failing.
`--view picture` sends the phone picture with numbered marks (the unmarked picture is kept).
`--walker choice` takes each step as one Jev request (below); with `--escalate`, a step whose Choice
confidence is under 0.5 is chosen by the chat model instead (an experiment, not the default; the trace
records `escalated`).

## Jev: atomic judgments as a pre-filter

`scenes jev <battery|first-press|calibrate>` uses TypeSafe's System One model (Jev) the way its docs
say: code owns the flow and builds the state; one request carries many narrow questions (Choice, Noul,
Score) with explicit criteria; code composes the answers and sends uncertain or flagged cases to a
stronger check. The key is `TYPESAFE_API_KEY` (environment only, never printed); the model is pinned
in `jev/client.ts` (`JEV_MODEL`; `SCENES_JEV_MODEL` overrides) and every output records the version
that answered, tokens, dollars and seconds. Answers are cached by the hash of exactly what was sent.

- `jev battery --manifest <shoot manifest> --out <dir> [--thresholds calibration.json]
  [--changed-only judged.json [--record]] [--size] [--theme] [--scene re]`: per page state, one request
  (`jev/battery.ts`): states a problem? says the cause? says what to do (and a Score of how specific)?
  per line, a word a non-engineer would not know? per line, untrue by the facts about the source it
  names? per button, the facts say it cannot succeed now? per pair of similarly named controls (paired
  in code), could a person confuse them? Facts go in the state for this judge only. Writes each
  state's raw probabilities and candidate findings. With `--changed-only`, a state is asked only when
  its words' hash differs from the one recorded at the last judged head; `--record` records them.
- `jev first-press --out <dir> [--job a,b]`: for each job, code presses its shortest path; on each page
  one request asks which control the person presses next (a Choice in three option orders, since Jev
  leans to the first option) and whether any control fits (a companion Noul). Reports the probability
  on a valid step, its spread across orders, whether it held, and the strongest wrong control. It
  never answers a browser confirm.
- `jev walk-states --walks <dir> --out <dir>`: every distinct screen the walks under `<dir>` reached,
  as a manifest `jev battery` reads (a failed Update, a confirm, a page only an action reaches).
- `--ledger <file>` on `battery` and `first-press` adds their findings as candidates;
  `first-press --from <first-press.json>` adds an earlier run's without starting a world.
- `jev calibrate --labels <file> --out <dir>`: the battery on labelled pages (`jev/calibrate.ts` gives
  the label format); agreement per property and threshold, with denominators. A threshold moves only
  with at least 8 labels and two of each kind.

## Judges and the ledger

`scenes judge <kind> --out <dir>` writes one self-contained folder per case: its inputs and a
`TASK.md` assembled from `judge/prompts/` (never the answer key, earlier findings or product code).
Any agent can answer a folder by writing `findings.json` there (page, world and dials, the visible
words quoted, what the person did, the consequence, kind, element, severity, evidence file; "no
finding" is allowed). `judge run --out <dir>` (or `--run` when making cases) sends each unanswered
folder to the model endpoint and keeps its raw answer as `answer.md`; `judge collect --out <dir>`
gathers every `findings.json`.

- `truth --world <w> [--dial] [--pages /a,/b]`: each page's screens as a person scrolls them, plus
  facts at the same moment.
- `alike --world <w> [--pages]`: a list page's rows side by side, plus facts.
- `job --walks <dir>`: each walk's trace, without facts.
- `look --run-dir <shoot dir>`: the anonymised picture set against BAR.md (judge-set).
- `mechanical --manifest <shoot manifest> [--ledger <file>]`: no model. Every check a shoot measured on
  a drawn page becomes a ledger finding (layer `mechanical`), open when found: a measurement needs no
  grounding. Raw codes and sideways-scrolling code on technical pages are left out (they belong there).
- `silent-faults --manifest <shoot --faults manifest> [--traces <dir>]`: no model. A page "says
  nothing when X is down" when its text with X down or slow equals the healthy text while it offers
  a control that, in some traced step (`~/.tmp/dc-scenes-runs`), made a call to X.

`scenes ledger add|verify|report --ledger <file outside the repository> --head <rev>`: one entry per
fault, identified by route (ids folded), world state (world and failing dials), defect kind and
element, so the same fault found twice is one entry; status candidate, open, fixed (with the run that
proved it), owner's call, or not a fault. A judge's finding is a **candidate** until a strong second
check (never the model that found it, never the local model) confirms from the evidence files that a
person sees it and that it is wrong: `ledger ground-cases --out <dir>` writes one folder per candidate
(entry, evidence copies, `TASK.md` from `judge/prompts/ground.md`); an agent writes `grounding.json`;
`ledger ground-collect --out <dir>` applies the answers and refuses a confirmation whose quote is not
in the evidence. Mechanical and silent-faults findings are measurements and are open when found. `verify [--dial k=v]` re-runs each open or fixed entry's world and
page and checks whether its quoted evidence is still on screen; `report` lists open entries by
severity and layer, candidates apart, and the trend across heads. `judge silent-faults --ledger <file>` adds directly.

## The switcher (for a phone)

`scenes switcher --port <18700-18749>` serves one plain page on this computer's LAN address. It lists
running worlds and every scene under the page it shows. Choosing one starts it, or reuses a world
already running it, and shows its dials as buttons. A world listens on 127.0.0.1 only, so **Open**
gives it a LAN port that forwards to it and signs the phone in on the way; the password is never
shown. It listens on that one address only (not every interface), and anyone on the LAN who can
reach it can open worlds as their owner: that is deliberate for a test tool, so run it only on a
trusted network. A world's LAN port closes when the world stops, however it stops. Cookies belong to
a host, not a port: opening a second world signs the phone out of the first. Ctrl-C stops the
switcher; the worlds keep running (`scenes ls`, `scenes down <id>`).

## Worlds, dials, facts

- **Catalogue.** Every world's registry publishes the shipped manifests in
  `reference-implementation/test/fixtures/shipped-manifests/connectors`. The server's own install
  service runs; `world/registry.ts` answers its three registry calls. Install, update and
  uninstall really happen, and a `catalog` step installs through the owner install route. Those
  three calls are also where the installer core verifies signatures, digests and provenance, so in a
  world that verification does not run: a release that fails verification is a state no world
  reaches yet, and world installs register as legacy-shaped (no verified source declaration).
- **Dials** (`world/dials.ts`): `catalogue`, `provider`, `browser` are live (read on each call);
  `search` and `password` are boot dials (the server's environment). A scene sets `dials`; `--dial`
  overrides; a `{ dial: "name=value" }` step turns one mid-scene. The steps run with live dials `ok`
  (they are the world's past); the scene's live dials apply when the steps are done. The control file
  is `<world dir>/dials.json`.
- **Call log**: `<world dir>/calls.jsonl`, one line per stand-in call (dependency, operation, caller if
  known, dial, answer).
- **Facts** (`world/facts.ts`): observations only. Raw values (installed and catalogue versions and
  digests, connection rows by status, active runs, last runs, grants, token and session rows against
  the scene clock, the server's own answers for password, sign-in apps and storage), never the
  product's rules re-derived; a failed read is `{ unknown }`. Reading facts changes nothing (no token
  minted, no registry call; `world-facts-live.test.ts`) and imports no console code
  (`world-facts.test.ts`). Facts are for judges: a walker doing a job is never given them.

Exit codes: 0 ok; 1 findings or uncovered states; 2 usage; 3 environment (build, ports 18700-18749,
Chromium); 4 a scene failed against the server (a validator rejected it, its `expect` text is
missing, or its declared row differs from the observed row). An application error screen or a page
still showing only loading placeholders is reported in the manifest without a picture. Explicit
`--loading` shots can still show placeholders. Errors go to stderr as
`{"error":{"code","message","hint"}}`; the hint is the next command to run.

## Add a scene

1. Add it to a file in `scenes/` with the builders in `scenes/kit.ts`, for example
   `sourceRow("row-10-paused", "Steam: paused", [steam("a", steamRun(2)), { on: "a", owner: "pause" }], "Paused")`.
   Steps are typed in `scene-types.ts`. Run messages are the connector protocol's `EmittedMessage`.
   Use real shipped manifests (`reference-implementation/test/fixtures/shipped-manifests/connectors`).
2. List the scene in `scenes/index.ts`. Its id becomes a `SceneId`.
3. Add it to the state it shows in `coverage.ts`.
   `publicOrigin` makes the scene browser forward a public reverse-proxy address while the harness
   still listens on loopback. It exercises address classification, not an actual tunnel or internet reachability.
   `{ skipSetup: true }` presses Home's real **Skip setup** button and waits for **Today**; later
   photographs reload with that browser's cookie, so the remembered choice is exercised.
4. Run `shoot --scene <id> --size phone --theme light` and read `consoleDecided` and `expect` in the
   manifest. A `store` or `uninstall` step marks the scene `seededBy: "store"`; use one only when no
   owner or runtime path reaches the state, and say why.

Data in scenes is invented. Scenes recorded from a real instance stay outside the repository.

## Gates

`scenes states` reports four gates and exits 1 on a gap:

- **Routes**: every `page.tsx` under `apps/console/src/app` is on some scene's page list (computed
  by `gates.ts` from the scenes' paths), or has `{ none: why }` in `routesWithoutScene`
  (`coverage.ts`). `apps/console/src/app/(console)/scene-coverage.test.ts` fails on a new page with
  neither.
- **Types**: the typed tables in `coverage.ts`, one per union a console page switches on to choose
  what to show. A `none` member is a gap; `notYet(...)` marks one a world could reach but no scene
  shows yet.
- **Kinds**: every connector kind is a source in `one-of-each-kind`, and that world shows each page
  that lists or configures connectors (`KIND_PAGES`).
- **Faults**: `generated/faults.json` was made from every current scene and page (its inventory), has
  variants, and each names a real page, a live dial and both failing values. `scenes faults` writes
  it from the call log: for each page that touched a dependency while loading, one variant with it
  down and, where the dial has it, one slow. `faults --scene …` writes `faults-partial.json` instead.
  Dependencies that only an action touches (pressing Update) are not discovered yet.

## Add a typed table

In `coverage.ts`, add `TypeName: { member: ["scene-id"], other: { none: "why no scene reaches it" } }
satisfies Record<TheUnion, Entry>`. A new member with no entry fails `types:check` through
`apps/console/src/app/(console)/scene-coverage.test.ts`, which also fails on an empty list.

## Tests

`node --import tsx --test e2e/scenes/*.test.ts`: `checks.test.ts` proves each check on a page made to
break it and on a clean page; `world.test.ts` drives the server's real install service through the
registry stand-in at each dial; `world-facts.test.ts` proves facts import no console code;
`claims.test.ts` races processes for one claim; `jev.test.ts` checks what the Jev pre-filter asks and
how code composes the answers (no network).

## Limits

- The remote-browser helper's security-code field needs a fake browser-surface allocator (stage E).
- SQLite `datetime('now')` defaults read real time, not the scene clock.
- A `connect` step adds a source of every connector kind: static-secret connectors through the draft
  and sign-in capture, the rest through the connector's own run action. It does not walk the
  browser sign-in or provider (OAuth) sign-in a person would. A `form` step can submit a fictional
  export through the file picker. Connectors whose runtime
  needs a binding this host lacks (desktop session, enforced network constraints, page-context
  browser features) are added, and their first sync fails at launch, as on a real server host.
- No stand-in yet for the desktop app's background service, remote access providers, push services,
  OAuth providers or a second computer (DEPENDENCIES.md, rows 5 and 10-16).
- Several `scenes` runs may share the computer: each claims its ports (18700-18749) and its `--out`
  directory through lock files in `~/.tmp/dc-scenes-ports` and `<out>/.scenes-run.lock`
  (`claims.ts`); a crashed run's claims are taken over. Two runs into one `--out` are refused.
