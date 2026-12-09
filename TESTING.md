# Testing

How to run the tests in this repository, what each tier isolates, and what it costs.
This page covers the desktop client (`src/`, `src-tauri/` TypeScript, `scripts/`),
`apps/console`, `packages/*` and `e2e/`. The reference implementation has its own
gate; see
[`reference-implementation/TESTING.md`](reference-implementation/TESTING.md).

## Tiers

| Tier | Command | What runs | When | Measured (this host, inside `test-sandbox`) |
|---|---|---|---|---|
| fast | `pnpm run test:fast` | The lanes your change probably affects, compared with `git merge-base HEAD origin/main` or `TEST_FAST_BASE` (Vitest `--changed` for client files; console tests matched by file, directory or import name, else the whole console suite; whole package for `packages/*`) | Edit loop. Not a gate | first lane 3.6 s; one client and one console file edited: 10.2 s |
| client unit | `pnpm run test:unit` | Root Vitest suite, no typecheck | Before you push | 23.6 to 28.0 s wall, 83 CPU-s, about 1.0 GB peak |
| client | `pnpm test` | Typecheck, then the client unit tier | Before you push | typecheck plus the above |
| console | `pnpm --dir apps/console` test | `node --test` over `apps/console` | Before you push | 59.8 s wall, 119 CPU-s, 1.1 GB peak |
| packages | `pnpm --dir packages/<name>` test | That package's `node --test` suite | Before you push | local-collector 3.4 to 4.2 s, connector-protocol 3.2 s, collector-runtime 8.9 s |
| e2e | `pnpm run test:e2e` | The three Playwright specs against a disposable reference server and console | Before changing owner-facing pages or live settings | 59 to 75 s wall, 66 to 80 CPU-s, 2.3 to 2.8 GB peak (the console build is most of it) |
| CI | pull request | `client-tests` (typecheck 101 s; client and console tests 233 s, of which `pnpm install --frozen-lockfile` 81 s and the console build 45 s), `rust-unit-tests` (399 s), OCI e2e (76 s), pack-install-run (115 s), diff-aware mutation (80 to 96 s per cohort, advisory) | Every PR | GitHub-hosted runners |

The client unit tier, the console suite, `test:fast` lanes and `test:e2e` run inside the
vendored `scripts/test-sandbox/test-sandbox` (see its README); `pnpm test` runs the
typecheck first, outside it. Package suites run in it through `test:fast`, or as
`scripts/test-sandbox/test-sandbox -- pnpm --dir packages/<name>`. test It puts the run in a systemd scope under one host-wide slice, so all
test runs on a machine share one CPU and memory budget (default per run: 400% CPU,
8 GiB), gives it a loopback-only network and a private `/tmp`, kills every descendant
when it ends, and prints one JSON receipt with wall time, CPU-seconds and peak memory.
Without a systemd user manager or bubblewrap (macOS, many CI runners) it runs without those limits and says so in the receipt, except for `test:e2e`, which then refuses to start; CI sets
`TEST_SANDBOX_DISABLE=1` because the hosted VM is the isolation boundary.

`pnpm run test:e2e` refuses `E2E_BASE_URL`, `E2E_DATA_DIR`, `E2E_OWNER_PASSWORD`,
`E2E_REMOTE_BASE_URL` and `E2E_BUFFERING_BASE_URL` and starts its own stack with its own
data directory, database, password and ports. Do not point these specs at a running
console. See `e2e/README.md` for what the hermetic run cannot cover (the connector
catalog comes from `ghcr.io`). After changing the harness, run
`node --test e2e/harness-cleanup.test.mjs` once outside any sandbox: its real
`test-sandbox` containment case skips when nested and on CI runners.

The reference implementation: `pnpm --dir reference-implementation` test (SQLite
profile) and `pnpm --dir reference-implementation` run test:postgres (a private
PostgreSQL 18 cluster per run). It is large; `test:fast` does not run it and prints a
pointer instead.

## Worktrees and repeated gates

Two helpers keep many worktrees on one machine from repeating the same heavy work.
Both live in `scripts/dev/`, have tests beside them, and need Linux with bash, git and flock
(neither works on macOS: no `flock`, no GNU `cp -al`).

**Dependencies: `scripts/dev/link-dependencies.sh`.** A new worktree has no
`node_modules`. Run it there instead of installing by hand, using the Node version `.nvmrc`
names. The root project is a pnpm project: pnpm keeps one content store per machine and
links each package from it, so a second worktree costs links, not a second copy, and the
script just runs `pnpm install --frozen-lockfile`. Folders that still have a
`package-lock.json` (`release-tooling`) go through a pool, described below (Node and
platform are part of the pool key, because native add-ons are built for one):

```bash
scripts/dev/link-dependencies.sh            # root install: node_modules and the workspaces' own
scripts/dev/link-dependencies.sh --with e2e,release-tooling   # also folders with their own lockfile
scripts/dev/link-dependencies.sh --build    # then build the workspace packages, as CI does
scripts/dev/link-dependencies.sh --verify   # check the pool files are still as installed
```

For a folder with a `package-lock.json`, the first worktree with a given lockfile runs `npm ci` once and keeps the result in
`.pool/` of the main clone (`DC_DEP_POOL` moves it; it must be on the same filesystem).
Every later worktree with the same lockfile hard-links the pooled files: about 35 MB and
a few seconds instead of 2.25 GB and a full install. Pooled files are read-only, so a
program that writes one in place fails with "permission denied" instead of changing every
worktree. Deleting `node_modules`, `npm ci` and `npm install` in a worktree are safe: they
remove or replace files and leave the pool alone. A pool entry whose files all have a link
count of 1 (`find .pool/<entry>/tree -type f -links +1 -print -quit` prints nothing) is used
by no worktree and can be deleted.

**One gate run per commit: `scripts/dev/gate-once.sh`.** Put it in front of any gate:

```bash
scripts/dev/gate-once.sh -- pnpm test
scripts/dev/gate-once.sh -- pnpm run typecheck
```

The first caller on a tree runs the command; callers on the same tree that arrive while it
runs wait and get its log and exit code. Later callers get a stored pass. A failure is
shared only with the callers that waited for it, so a fixed or flaky failure does not stick.
The key is the tree of `HEAD`, the committed lockfiles, the command and its folder, and the
Node version; with uncommitted changes it just runs the command. Results live in
`~/.cache/dc-gate/` (`DC_GATE_CACHE`, `--rerun` to force a run). A lane's own
gate script (for example a `local-ci.sh`) should end with
`exec scripts/dev/gate-once.sh -- <its gate>`.

## Isolation contract

| Scope | What | Why |
|---|---|---|
| Shared, read-only | `node_modules`, toolchain, Playwright's Chromium, the console build (`apps/console/.next`) within one e2e run | Immutable inputs; building or installing per worker is pure cost |
| Per run | The sandbox scope, network namespace, `/tmp` and `TMPDIR`; the e2e stack (server, console, data dir, SQLite DB, password, ports) | Another run's scratch and network cannot be reached. Files in the checkout (`apps/console/.next`, `e2e/test-results`) and Unix-domain sockets on the shared filesystem are not isolated, so run one e2e harness per checkout |
| Per worker | Vitest workers (at most 4, matching the 400% CPU budget), `node --test` files (2 at a time) | More workers than CPUs only adds memory and trips 5 s timeouts |
| Per test | Temp roots registered with `t.after` (outbox databases), `:memory:` databases for queue-policy cases, fake timers for UI delays | Tests clean up their own state and do not wait real time |
| Locked or serial | e2e: one Playwright worker, one harness per checkout | The live-settings spec changes stack-wide settings, and the console build directory is shared within a checkout |

Root client unit tests cannot use the network: `src/test/setup.ts` pins the `VITE_*` endpoints to
`.test` origins and blocks `fetch` and socket connections to any host but `localhost`,
`127.0.0.1` and `::1`. Inside the sandbox the network namespace blocks the rest, such
as subprocesses. The console and package `node --test` suites have no in-process guard; only the sandbox's network namespace covers them.

## Rules

- A bug fix comes with a test that fails without the fix (see `AGENTS.md`). Put the
  failing output in the PR.
- No automatic retries. A flaky test is a bug: find the cause (two found this way:
  a test that wrote its `.deb` fixture into the scanned repo tree, and a temp-file race
  in the blob spool's `put()`), fix it, and keep the test. If it cannot be fixed at
  once, skip it with a reason that names an open issue.
- Prefer a test that calls the code over one that matches its source text. Keep
  source-text checks only for absence or layering rules, and start their titles with
  `source:`.
- Measure a test-infrastructure change before and after with interleaved runs under a
  fixed budget, and report wall time, CPU-seconds, peak memory and test counts.

### Before adding or changing a test

- Name the observable behavior and the realistic regression the test would catch.
- Check existing coverage first. If a test already catches the regression, don't add another;
  extend the closest existing test if an assertion is missing.
- Exercise the production path that owns the behavior. Don't use a test-only export, hook or
  mock that supplies or bypasses the behavior you're checking. Hooks that only pause or inject
  a fault while the production path runs (the reference implementation's crash points and
  phase hooks) are fine.
- For a negative case, use otherwise valid input so the test reaches the guard it names.
- Slow or static is not by itself a reason to delete a test that catches a regression no
  other test catches.

## Gap to excellence

Compared with the practices in the cross-project survey of mature test suites
(Kubernetes, CPython, Django, Bun, SQLite, Google, Meta and others).

| Exemplar practice | Here | Measured | Status |
|---|---|---|---|
| A fast gate on every PR that must pass before merge | CI runs on every PR, but the only required check on `main` is DCO; `client-tests` is not required | 0 required test checks | Open: needs a repository admin to require `client-tests` and `rust-unit-tests` |
| Change-based selection locally, full run as backstop | `test:fast` locally; full suites in CI | 3.6 s first signal vs 23.5 s client and 50 s console suites | Closed |
| Slower tiers on a schedule | Most CI runs per PR (the OCI e2e job and package verify only when their inputs change); the browser e2e specs run only locally | e2e 65 to 70 s locally | Open: the harness's own 20 safety tests run in `client-tests`; a scheduled job that runs the specs is next |
| No retries; flakes are owned work | No test runner retries failed tests; no quarantine list | 2 flakes fixed at the cause this round | Partly closed: policy above; no flake tracker yet |
| Regression test for every fix | Required by `AGENTS.md` for reported bugs | every fix this round had a fail-before test | Closed for agents; not tool-enforced |
| Test the tests | Diff-aware mutation on every PR (advisory); empty Vitest collection fails CI | mutation 80 to 96 s per cohort | Closed |
| Hermetic unit tier | Network guard plus sandbox network namespace | guard blocks fetch, net, tls; 4 pinning tests | Closed |
| Host-wide resource budget for concurrent agents | `test-sandbox` slice and per-run receipts | every local run reports `cgroup+netns` | Closed |
| Behavior over structure | About 110 `apps/console` test files still assert on source text, mostly what a page renders | 125 of 263 files at the start; wire contracts converted | Open: render contracts belong in the e2e tier |
| Timeouts sized for a loaded host | `release-atomicity.test.ts` and `App.bootstrap.test.tsx` hit the 5 s default with more workers than CPUs | 0 of 3 failures at 4 workers, 3 of 3 uncapped at 400% CPU | Partly closed by the worker cap |
| Coverage ratchet | None | none | Not adopted: contested in the survey; mutation evidence per PR is the stronger signal here |
