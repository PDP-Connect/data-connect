# Worker brief for the structural close-out (temporary; deleted before this batch merges)

## Setting (same for every step-0 job)
Repo PDP-Connect/data-connect. Start from branch `structural/step-0-1208` at the commit named in your task. Work on a new branch `structural/s0-JOB` and open a pull request whose BASE is `structural/step-0-1208` (never main, never integration).

DataConnect is a desktop and web app where a person connects data sources, syncs their records, and lets apps read them. The console is the Next.js app in `apps/console` (pages under `apps/console/src/app/(console)/`). `reference-implementation/vendor/display` is the shared display package (`@pdpp/display`) used by the console, the server and the CLI; `vendor/operator-ui`, `vendor/brand`, `vendor/brand-react` are shared UI, all edited in this repo.

We are giving each repeated fact one home and adding a source-scan rule per fact so it stays there. Step 0 (this job) adds homes and rules ONLY: no call site moves, nothing a person sees changes. Later workers, one per folder area, move the call sites. Do NOT edit `reference-implementation/vendor/display/src/index.ts` (other open PRs edit it); the display package already exports the subpaths `./relative-time`, `./date-words`, `./plain-words`, `./run-status`, `./binding-kinds`, `./standing-words` (see its package.json) for the new homes.

## The scan kit (already on the base; read `apps/console/src/lib/source-scan.ts` and `apps/console/src/app/scan-allowlists/README.md` first)
- A rule is `apps/console/src/app/scan-rules/<rule>.rule.ts` with `export const rule: ScanRule = { rule, scope, extensions?, violations, exempt }` and a test `apps/console/src/app/scan-rules/<rule>.test.ts` that (1) calls `defineScanRule(rule)` and (2) has plain unit cases: `rule.violations(<small breaking snippet>, <path>)` reports, and the clean form that uses the home reports nothing. `exempt` names the home files with a reason. Use `withoutComments` and `matchLines` from the helper.
- Then from the repo root run `node --import tsx apps/console/scripts/seed-scan-allowlists.ts <rule>` (writes today's debt into `apps/console/src/app/scan-allowlists/<rule>/<area>.txt`) and commit those files. Never hand-edit a list.
- A rule must catch the real pattern with few false hits: after seeding, open 5 listed files and check each really breaks the rule; tighten the predicate if not. Report the file count per rule.

## Rules for you
- Run only named tests: `node --import tsx --test <files>` from the repo root for `.ts` tests; for `.tsx` tests `cd apps/console && npm run test:files -- "<path or glob>"`. Typecheck: `npm run types:check --workspace=apps/console`; display: `npx tsc --noEmit -p reference-implementation/vendor/display`. Never run whole suites or package builds.
- Tests (repo TESTING.md): name the behaviour and the regression each test catches; exercise the real home, no test-only exports or mocks of the thing under test; a source-text check only for absence or layering rules, its title starting with `source:`. A display change is tested against a connector's real published manifest shape (`reference-implementation/test/fixtures/shipped-manifests/`) and a real-shaped record, never an invented declaration.
- No branch on a connector's name anywhere in console or display code.
- Edit only the files listed under "Files" plus the generated allowlist files of your own rules. If you need another file, stop and say which and why.
- Commits: Conventional Commits (`feat(display): ...`, `test(console): ...`), imperative subject, signed off (`git commit -s`), last line `Assisted-by: AI`. No vendor or model names, no "Generated with", no co-author lines. Stage explicit paths only (never `git add .`, `-A`, `-u`, `commit -a`).
- PR body: open with one paragraph in product words (what a person using DataConnect can now count on, in words they know: data source, records, sync, the app); name no file, component or field there; put those after it. Last line of the PR body: `Assisted-by: AI`.
- After two failed fixes for the same problem, stop, test the shared premise, and report instead of patching further.
- Report: PR URL, head SHA, files changed, raw output of the named tests and typecheck, file count per rule, anything you could not do, open risks.
