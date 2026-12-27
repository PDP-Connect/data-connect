# Desktop and npm releases

## Automatic desktop releases

A merge to `main` runs `client-tests.yml` (client typecheck and client/console tests) and `reference-implementation.yml` (the server tests). When either push run finishes, `desktop-release.yml` checks that both have a successful push run for that exact SHA. If one is missing, it exits without releasing; the later of the two completions does the release. It then checks out the SHA, confirms that no newer commit of `main` changes the app, and computes a version. A merge that changes only the website (`apps/site`, the README, `site-follow.yml`) releases nothing: `site-follow.yml` deploys the site by itself, and a release that is being built goes on. Pull-request, fork, failed and cancelled CI runs cannot publish. Other CI workflows are not part of the gate.

The version script reads commit messages since the highest reachable stable build with all five desktop installers: a full release or a prerelease marked as waiting for signing. Release notes start at the newest reachable full release, so abandoned waiting builds do not lose changes. Empty historical npm releases, drafts, unmarked prereleases and unreachable tags are excluded. It refuses to guess if no full desktop release exists.

| Commit | Bump |
| --- | --- |
| `fix:` or `perf:` (with optional scope) | Patch |
| `feat:` (with optional scope) | Minor |
| Conventional header with `!`, or `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer | Minor while the major version is 0 ([SemVer item 4](https://semver.org/spec/v2.0.0.html#spec-item-4)); major from 1.0.0 on |
| `test:`, `docs:`, `ci:`, `chore:`, `style:`, `refactor:`, `build:`, `revert:` without a breaking marker | None |

The highest bump in the range wins. Merge commits are ignored unless their messages follow the convention; ordinary merge histories still include the component commits. With squash merges, the squash commit's title/body must preserve the release intent. An explicit breaking marker overrides an otherwise ignored type.

A pull request to `main` fails the check "builds a version or says that none is meant" when it changes something outside the website, no commit builds a version, and at least one commit has no type. Title one commit `fix:`, `feat:` or `perf:`, or give every commit a type such as `chore:` when no version is meant. The check reads the commits, not the pull request's title. Run it yourself with `node scripts/desktop-release.mjs check origin/main HEAD`.

The coordinator reserves `vX.Y.Z` at the tested commit through the GitHub API and creates a draft release. It never changes an existing tag. Tag reservations are read from origin, so unrelated tags in a shared local checkout do not affect version selection. If a historical npm tag or abandoned draft already occupies the computed version, it advances the patch until it finds an unused version. A retry at the same SHA reuses its draft or tag-only reservation, and skips a waiting or full release. Failed/cancelled drafts remain visible; a later merge computes from the latest waiting or full build. Abandon a waiting release by leaving it marked and never finalizing it; never delete that release or move its tag.

The coordinator calls `release.yml` as a reusable workflow. That workflow still owns the four desktop build legs, five installer uploads, DMG attestations, Core multi-platform build, secret scans and digest-preserving publication. Automatic builds set the selected tag version in each checkout, in `src-tauri/tauri.conf.json` and in the product identity that Settings shows (`scripts/product-version.mjs`), before verifying the tag/commit/version identity. This is a build-time change: `main` receives no bot commit. `Cargo.toml`'s `0.1.0` is the crate version and root `package.json` is a private workspace; neither is the desktop product version. Tauri reads the product version from `tauri.conf.json`.

Before anything is uploaded, `release.yml` installs each new installer on an empty Mac (Apple silicon and Intel), Linux and Windows machine, starts the app, adds one data source, reads one record back, and finds both again after a restart of the app (`scripts/add-source-acceptance.mjs`); if one system cannot, nothing is published.

After desktop upload and Core publication succeed, the coordinator publishes the draft as a marked prerelease, explicitly not Latest. GitHub Latest stays on the previous release until both signed Mac installers have been imported and verified. The Core image is `ghcr.io/pdp-connect/data-connect/core:<version>` for linux/amd64 and linux/arm64. The build publishes only that version tag and its digest, never `core:latest`: `core:latest` moves when the version becomes GitHub Latest (see [Signed macOS installers](#signed-macos-installers)). There is no floating tag such as `0.18`.

The build job is in the `desktop-release-main` concurrency group: the build of a newer commit cancels an older one. Only a commit that `prepare` gave a tag gets there, so a late CI completion for an old commit, or a merge that changes only the website, cancels nothing. Every eventual release has notes since the last full desktop release.

## Read-only version plan

```bash
node scripts/desktop-release.mjs plan
# Inspect another locally available commit/ref:
node scripts/desktop-release.mjs plan <ref>
```

The default target is local `origin/main`. The command pins that ref to a SHA, prints the desktop baseline, commit count and selected version (or skip reason), and uses the same version and remote-tag collision rules as the coordinator. It reads Git history, origin's tags and the GitHub releases API. It does not fetch, write files, create tags/releases or trigger workflows. Use a checkout with current main history and release tags; check the printed SHA against GitHub before relying on the result. `GITHUB_REPOSITORY` defaults to `PDP-Connect/data-connect` for this command. The plan predicts version selection, not whether the CI gate has passed.

At the 2026-10-21 inspection, main `79ac35bfb1e4757b8e5ee4baaea1d8fe884ea66c` had baseline `v0.7.54`, 827 commits since it, and selected `v0.8.0`. Newer complete desktop releases through `v0.7.63` are prereleases and remain excluded. Published Apple Silicon installer names use `_aarch64.dmg`; the script accepts that and `_arm64.dmg`. Historical breaking commits bump minor because the major version is 0.

Automation never selects 1.0.0 from a 0.x baseline; going to 1.0.0 is an owner decision. To start at a chosen version instead, add a reviewed bootstrap record with the exact history cutoff SHA and first version (for example `0.7.64`, after checking availability). Both plan and prepare should consume that record until the first complete automated release is published, then use the ordinary release baseline. This is a proposed follow-up; no version override or historical-baseline change is enabled here.

## npm publishing

`npm-release.yml` publishes `@pdpp/connector-protocol`, `@pdpp/collector-runtime`, `@pdpp/local-collector`, `@pdpp/read-core`, `@pdpp/cli` and `@pdpp/mcp-server` in lockstep, with scope rules, quality checks, OIDC trusted publishing, dependency pins and registry/provenance verification. The `pkgRoot` of each `@semantic-release/npm` step in `.releaserc.yaml` is the list of packages (`scripts/lockstep-packages.ts` reads it); the pin, the publish barriers, the provenance check and the postcondition derive from it. Its tags are now `npm-vX.Y.Z`. The GitHub release plugin is removed, so npm no longer creates empty releases or competes for Latest. Desktop uses `v*` from this change onward; historical tags and releases remain untouched.

semantic-release 26 requires Node >=26.13, while the repository's packages and CI run on Node 24 (and the CLI and read-core on a Node 22.14 floor). It is therefore installed apart from the root workspace, in `release-tooling/` with its own lockfile, and only the steps that run it (and the tests that import it, `npm run test:release-tooling`) switch to Node 26.13.1. `release-tooling/forced-release.ts` is the forced-release entry point.

On the first npm run with no reachable `npm-v*` tag, `npm-release-tags.mjs` reads the registry `latest` versions of the three packages the stream had then, chooses the highest (including partial lockstep publication), requires a reachable legacy `v<version>` tag, and creates the matching `npm-v<version>` alias at the same commit. It fetches the alias before semantic-release computes the next version. Subsequent runs skip migration. Unknown registry state or a missing legacy tag fails rather than restarting npm at 1.0.0. The npm workflow's existing serialization protects migration against another npm run.

## Manual runs and recovery

Re-run the failed automatic workflow in Actions, or dispatch `desktop-release.yml` on `main`. Dispatch requires successful `client-tests` and `reference-implementation` push runs for the exact commit too. A draft at that SHA can be rebuilt and published without moving its tag. If a merge that changes only the website follows an app commit whose checks failed, run the checks of the app commit again: the website's merge does not release it. A commit that a later release already contains is not released again. A newer commit that changes the app supersedes old automatic work; dispatch releases the current head only, whatever it changes.

Existing manual commands remain available:

```bash
pnpm run release:github --version <version> --dry-run
pnpm run release:github --version <version>
pnpm run release:versions
pnpm run release:github --version <version> --check-version
```

`release:github` requires a clean target branch (default `main`), bumps and commits the version in both files, pushes them, and creates the release. Human-created releases still trigger `release.yml` through `release: created`. Unlike the automatic path, that manual command publishes the release before assets finish. Manual release and automatic release creation should not run concurrently; they can reserve the same version.

The original desktop dispatch modes remain:

```bash
# Build a ref without publishing a release
gh workflow run release.yml -f ref=<ref>
# Install an existing release on fresh macOS/Windows VMs, without building
gh workflow run release.yml -f release_tag=vX.Y.Z
# Force the existing npm release path (reason required)
gh workflow run npm-release.yml -f release_type=patch -f reason='<reason>'
```

A manual published prerelease builds desktop and its versioned Core image. No build moves `core:latest`, also not that of a full release published by hand; for that one, run `gh workflow run core-latest.yml` once it is Latest and its image is published. Draft release creation does not start a release-event build. The automatic path explicitly calls the reusable workflow, so it does not depend on events produced with `GITHUB_TOKEN` triggering another workflow.

## Signed macOS installers

A desktop build first publishes as a waiting prerelease, with unsigned Mac installers that macOS blocks. Automatic signing dispatch is unchanged; import and finalize by hand even when that dispatch succeeds. Run `pnpm run release:sign-macos vX.Y.Z` to add `DataConnect_X.Y.Z_aarch64_signed.dmg` and `DataConnect_X.Y.Z_x86_64_signed.dmg` to it. The script starts `sign-dataconnect-release.yml` in `vana-com/unity-surfaces`, which holds the Apple credentials, and waits for it (about 41 paid Mac minutes in October 2026). That run signs both installers, has Apple notarize them, checks them with Apple's tools on a Mac, and publishes them in its own private repository. The script checks that they come from this release's commit and were made from the exact unsigned installers that are public now (the signing run lists their SHA-256 digests), adds them without replacing any file, and downloads them again without credentials to compare SHA-256 digests. It needs `gh` 2.87 or later, signed in with write access to both repositories, and about 1 GB of temporary space (`TMPDIR` sets where); it needs no other secret. After both signed files verify, the script clears the waiting marker and makes the release full, then finds the highest full stable release with both signed Mac installers, sets Latest to that version, verifies it and corrects it once if necessary. It starts the website build after Latest is correct. Then it starts `core-latest.yml` and waits for it: that run points `core:latest` at the image already published for GitHub Latest, without a rebuild, reads it back, and fails if it differs. It never moves `core:latest` to an older version, and a second run is harmless. If it fails, the command fails too, although the release is already Latest; read that run, then run the command again or start only `gh workflow run core-latest.yml`. Run one finalize at a time; if a second process or interruption leaves the pointer wrong, rerun the command. An old unmarked prerelease is never promoted. It is safe to run again after an interruption; if the signing run is still going, add `--run <id>` so that it does not start a second one. If an upload was cut off, GitHub can keep an unfinished file (state `starter`) under that name; the script then stops and names the one file to remove by hand, because it never deletes anything itself. If signing fails, read that run's log before you retry: HTTP 403 "A required agreement is missing or has expired" means the Apple Developer account holder must accept an agreement, and a retry will not help.

## Repository settings and first-run checks

- Actions must be enabled, including reusable workflows and the pinned actions. Allow `GITHUB_TOKEN` the job-requested `contents: write`, `actions: read`, `packages: write`, `id-token: write` and `attestations: write` permissions. The coordinator needs no PAT or new secret. Existing builders use `GITHUB_TOKEN`; macOS installers remain unsigned and notarization remains downstream.
- Tag rulesets/protection must permit the Actions identity to create `v*` and `npm-v*` tags. Branch protection on `main` needs no bypass: automatic releases never push commits to it. Protect workflow edits with the repository's normal review policy because `workflow_run` jobs have write privileges.
- GHCR must permit this repository's Actions token to publish the existing Core package. Every lockstep package needs an npm trusted-publisher binding to `npm-release.yml` on GitHub-hosted runners; `@pdpp/read-core`, `@pdpp/cli` and `@pdpp/mcp-server` need theirs moved from PDP-Connect/pdpp before their first release here. No `NPM_TOKEN` is added.
- Before enabling, inspect the last complete desktop release and its reachable tag. The first automatic run can contain many historical conventional commits; at 0.x the largest possible bump is minor. Missing old installer assets cause a closed failure or selection of an older complete baseline. Check the run's printed baseline/version and the npm migration's legacy tag.
- Cancellation can leave reserved tags, drafts, uploaded installers or a versioned Core image; those are retained and never silently deleted. `core:latest` stays on GitHub Latest while macOS signing or manual finalization is pending; a waiting version can be tried by its version tag. Retry the same SHA. Automatic DMG attestations originate from the main workflow context rather than a release-event tag context; downstream signer policies must allow the reusable workflow through this coordinator. Hosted installers, GHCR, npm and signer integration must be verified in the first live run.

## Prior art used

[release-please](https://github.com/googleapis/release-please) parses conventional commits and maintains release PRs. Its additional merge step does not meet the request to release each qualifying main merge. [semantic-release](https://semantic-release.org/usage/configuration/) directly automates release versions and supports separate tag formats; npm keeps that established implementation here. [tauri-action](https://github.com/tauri-apps/tauri-action) supports branch-triggered native builds and draft releases. This implementation uses that branch-driven pattern after CI, retaining this repository's existing bundle finalization and publication checks instead of adding a second Tauri build matrix.

Local validation: `node --test scripts/desktop-release.test.mjs scripts/npm-release-tags.test.mjs` and `actionlint -shellcheck=''` on the changed workflows. The new tests also run in client CI.
