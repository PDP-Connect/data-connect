---
name: verify-dataconnect
description: Check that DataConnect's web console still works for a person, by walking its journeys in a real browser against a disposable server. Use after changing the console or the reference server, when asked whether a feature works, or when adding a feature that a person uses.
---

# Verify DataConnect

```sh
node e2e/verify-journeys.mjs
```

It builds the console, then walks every journey in `e2e/journeys/`, each on its own new app with made-up data. A journey does what a person does: press, type, wait for the result, close the page and come back later. The whole run takes about 4 minutes on a GitHub machine, build included; one journey takes 11 to 25 seconds.

## Read the answer

| Answer | Exit code | What to do |
| --- | --- | --- |
| works | 0 | Every claim of the journey held. |
| broken | 1 | The named claim did not hold, on two new apps in a row. Look at the page it saw, then at your change. |
| could not tell | 2 | The app did not start, the made-up data could not be put in, the walk ended early, or the journey was broken only once. Find out why and run it again. **Never report this as a pass.** |

The answer is the program's, from what the browser saw. Report it as printed. Do not turn "broken" into "works" because the page looks right to you, or because the failure looks unrelated: show the evidence and say what you think.

For every journey, `.verify-journeys/journeys/<id>/` holds `run.log`, the answer (`browser/<id>.answer.json`), and the page at every claim as a picture and as text (`browser/seen/<id>/`).

## Run less, or side by side

```sh
node e2e/verify-journeys.mjs --only grants --only search   # these journeys
node e2e/verify-journeys.mjs --part 1/2                    # half of them; run 2/2 on another machine
node e2e/verify-journeys.mjs --jobs 1                      # one app at a time (default 2)
```

The [feature map](features/README.md) says which journey checks which feature, and what no journey checks. If your change is in the last column, say that it was not checked.

## Prove the check

```sh
node e2e/verify-journeys.mjs --prove
```

It plants every break in `e2e/journeys/breaks/`, one at a time, in a private copy of the checkout, and requires that its journey answers "broken" at the claim the break is about. Each break in the console needs a new build, about 2.5 minutes and 9 GB of memory, so `--jobs 2` needs twice that memory. All 23 breaks take about 15 minutes in six parts on six machines (`--prove --part 1/6 --jobs 1`), and more than an hour on one. Run it for a journey you add or change (`--prove --only <id>`), and for all of them when you change `e2e/journeys/person.ts` or `e2e/journeys.spec.ts`.

A break that no longer applies, because the code it changes has moved, gives "could not tell". Plant the same fault in the new code. Do not delete the break.

## Add or change a journey

1. Write `e2e/journeys/<id>.journey.ts`. Copy a short one, such as `search.journey.ts`.
2. Put in data whose names come from `word(…)`. They are new in every run, so an empty, stale or example page cannot pass.
3. Each `claim` is one sentence that the person would say, and everything it takes to see it. Read back what the app says it did: after "Remove access", the app that lost access tries to read.
4. Come back later (`me.comeBack()`) for anything the app should keep. A journey that never presses or never comes back answers "could not tell".
5. Save a break as `e2e/journeys/breaks/<name>.patch`: the smallest change to the app that a person would notice. Its first lines say what breaks, which journey and claim must notice, and whether the console must be rebuilt.
6. `node e2e/verify-journeys.mjs --prove --only <id>`: the untouched app works, and the break is noticed.
7. Add it to the feature map.

Never widen a claim to make a run pass. If the words changed on purpose, change the words in the claim and prove the journey again.

## Pictures of every page

`capture.spec.ts` opens every console route once and saves pictures and visible text for a reader. It does not say that anything works.

```sh
pnpm --dir e2e run test:e2e capture.spec.ts
```

`doctor.spec.ts` is the quickest check that the app starts and that the owner can sign in.

## Limits

- Linux with `bubblewrap` and a systemd user session. The harness (`e2e/harness.mjs`) refuses to run without isolation: the app reaches only itself, on a random port, with a new data folder and password. It rejects `E2E_BASE_URL`, `E2E_DATA_DIR` and `E2E_OWNER_PASSWORD`. Never point it at a real server.
- Web console and reference server only. The desktop window, tray, keychain and installers are not covered.
- Data source companies, the source registry and the browser vendor's push service are stand-ins. A company that changes its own site is not noticed here.
- One run at a time in a checkout: runs share `apps/console/.next` and `.verify-journeys/`.
- The harness stops what it started. Do not kill processes by name. `.verify-journeys/` is ignored by git and may be deleted.
