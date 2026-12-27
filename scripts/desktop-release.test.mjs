// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  buildsNoVersion,
  nextVersion,
  desktopBase,
  newestAppCommit,
  setBuildVersion,
} from "./desktop-release.mjs"
import {
  PRODUCT_IDENTITY,
  TAURI_CONFIG,
  readProductVersions,
} from "./product-version.mjs"

for (const [message, expected] of [
  ["fix: repair launch", "1.2.4"],
  ["fix(desktop): repair launch", "1.2.4"],
  ["perf(core): reduce allocations", "1.2.4"],
  ["feat: add export", "1.3.0"],
  ["feat(desktop): add export", "1.3.0"],
  ["fix!: remove API", "2.0.0"],
  ["feat(api)!: remove API", "2.0.0"],
  ["refactor!: remove API", "2.0.0"],
  ["fix: remove API\n\nBREAKING CHANGE: old API removed", "2.0.0"],
  ["chore(core): remove API\n\nBREAKING-CHANGE: old API removed", "2.0.0"],
  ...[
    "test",
    "docs",
    "ci",
    "chore",
    "style",
    "refactor",
    "build",
    "revert",
  ].map(type => [`${type}: housekeeping`, null]),
  ["Merge pull request #123", null],
  ["not conventional\n\nBREAKING CHANGE: example", null],
])
  test(message, () => assert.equal(nextVersion("1.2.3", [message]), expected))

test("highest bump wins regardless of order or ignored commits", () => {
  const messages = [
    "feat: export",
    "docs: help",
    "perf: speed",
    "fix!: remove API",
  ]
  assert.equal(nextVersion("1.2.3", messages), "2.0.0")
  assert.equal(nextVersion("1.2.3", messages.reverse()), "2.0.0")
  assert.equal(nextVersion("1.2.3", ["fix: bug", "feat: feature"]), "1.3.0")
  assert.equal(nextVersion("1.2.3", []), null)
})
test("breaking changes bump minor while major is 0", () => {
  assert.equal(nextVersion("0.7.63", ["feat!: break"]), "0.8.0")
  assert.equal(nextVersion("0.7.63", ["fix: x\n\nBREAKING CHANGE: y"]), "0.8.0")
  assert.equal(nextVersion("0.7.63", ["fix!: break", "fix: small"]), "0.8.0")
})
test("malformed versions fail closed", () =>
  assert.throws(() => nextVersion("1.2", ["fix: bug"])))

const assets = [
  "DataConnect_0.7.63_arm64.dmg",
  "DataConnect_0.7.63_x86_64.dmg",
  "app.deb",
  "app.AppImage",
  "app-setup.exe",
].map(name => ({ name }))
const release = (tag_name, overrides = {}) => ({
  tag_name,
  draft: false,
  prerelease: false,
  assets,
  ...overrides,
})
test("baseline excludes empty npm releases, drafts, prereleases and unreachable tags", () => {
  const releases = [
    release("v0.7.63"),
    release("v2.5.1", { assets: [] }),
    release("v3.0.0", { draft: true }),
    release("v4.0.0", { prerelease: true }),
    release("v5.0.0"),
    release("npm-v6.0.0"),
  ]
  assert.equal(
    desktopBase(releases, [
      "v0.7.63",
      "v2.5.1",
      "v3.0.0",
      "v4.0.0",
      "npm-v6.0.0",
    ]),
    "v0.7.63"
  )
})
test("baseline uses semantic order and refuses missing installers", () => {
  assert.equal(
    desktopBase([release("v1.9.0"), release("v1.10.0")], ["v1.9.0", "v1.10.0"]),
    "v1.10.0"
  )
  assert.throws(
    () =>
      desktopBase([release("v1.0.0", { assets: assets.slice(1) })], ["v1.0.0"]),
    /No reachable/
  )
})
test("the version Settings shows is the desktop app's version", () => {
  const { configVersion, shownVersion } = readProductVersions(join(import.meta.dirname, ".."))
  assert.equal(shownVersion, configVersion)
})
test("materializes the tag version without altering other Tauri settings", t => {
  const dir = mkdtempSync(join(tmpdir(), "desktop-version-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const path = join(dir, TAURI_CONFIG)
  const identityPath = join(dir, PRODUCT_IDENTITY)
  mkdirSync(dirname(path), { recursive: true })
  mkdirSync(dirname(identityPath), { recursive: true })
  const identity = readFileSync(join(import.meta.dirname, "..", PRODUCT_IDENTITY), "utf8")
  const { shownVersion } = readProductVersions(join(import.meta.dirname, ".."))
  writeFileSync(identityPath, identity)
  writeFileSync(
    path,
    JSON.stringify({
      version: "0.7.63",
      productName: "DataConnect",
      bundle: { active: true },
    })
  )
  setBuildVersion("v1.3.0", dir)
  assert.deepEqual(JSON.parse(readFileSync(path)), {
    version: "1.3.0",
    productName: "DataConnect",
    bundle: { active: true },
  })
  assert.equal(
    readFileSync(identityPath, "utf8"),
    identity.replace(`"${shownVersion}"`, '"1.3.0"'),
    "Settings shows the released version"
  )
  assert.deepEqual(readProductVersions(dir), { configVersion: "1.3.0", shownVersion: "1.3.0" })
  assert.throws(() => setBuildVersion("npm-v1.3.0", dir))
})

// Exercise the actual coordinator CLI with fake git/gh executables. These tests
// cannot contact GitHub or create real tags, and assert the intended API writes.
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

function prepareFixture(t, overrides = {}, command = ["prepare"], event = "workflow_run") {
  const dir = mkdtempSync(join(tmpdir(), "desktop-prepare-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const bin = join(dir, "bin")
  mkdirSync(bin)
  const fixture = {
    sha: "a".repeat(40),
    main: "a".repeat(40),
    tags: ["v0.7.63"],
    messages: ["fix: launch"],
    releases: [release("v0.7.63")],
    refs: {},
    ...overrides,
  }
  const data = join(dir, "fixture.json")
  const log = join(dir, "calls.jsonl")
  const output = join(dir, "output")
  writeFileSync(data, JSON.stringify(fixture))
  writeFileSync(log, "")
  writeFileSync(output, "")
  const shim = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const f = JSON.parse(fs.readFileSync(process.env.FIXTURE));
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALL_LOG, JSON.stringify([tool, ...args]) + '\\n');
let result;
if (tool === 'git') {
  if (args[0] === 'rev-parse') result = ['HEAD', 'origin/main^{commit}'].includes(args[1]) ? f.sha : f.refs[args[1]];
  if (args[0] === 'fetch') result = '';
  if (args[0] === 'rev-list') result = f.app ?? f.main;
  if (args[0] === 'tag') result = (args[1] === '--contains' ? f.containing ?? [] : f.tags).join('\\n');
  if (args[0] === 'log') result = f.messages.join('\\0');
  if (args[0] === 'ls-remote') result = (f.remoteTags || f.tags).map(tag => (f.refs[tag + '^{commit}'] || (tag==='v0.7.63' ? '0'.repeat(40) : f.sha)) + '\\trefs/tags/' + tag).join('\\n');
} else if (tool === 'gh') {
  if (args.includes('--method')) { if (f.apiFailure) process.exit(1); result = ''; }
  else if (args[0] === 'release') result = '';
  else if (args[1].includes('/actions/workflows/desktop-release.yml/runs')) result = JSON.stringify({workflow_runs:f.runs.map(status => ({status}))});
  else if (args[1].includes('/git/ref/heads/main')) result = JSON.stringify({object:{sha:f.main}});
  else if (args.includes('--slurp')) {
    if (args.includes('--jq') || args.includes('--template')) {
      console.error('the --slurp option is not supported with --jq or --template');
      process.exit(1);
    }
    result = JSON.stringify(f.releasePages || [f.releases]);
  }
}
if (result === undefined) { console.error('Unexpected command', tool, args); process.exit(1); }
process.stdout.write(result);
`
  for (const name of ["git", "gh"]) {
    writeFileSync(join(bin, name), shim)
    chmodSync(join(bin, name), 0o755)
  }
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("desktop-release.mjs", import.meta.url)), ...command],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FIXTURE: data,
        CALL_LOG: log,
        GITHUB_OUTPUT: output,
        GITHUB_EVENT_NAME: event,
        GITHUB_REPOSITORY: "PDP-Connect/data-connect",
      },
    }
  )
  return {
    ...result,
    output: readFileSync(output, "utf8"),
    calls: readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(s => JSON.parse(s)),
  }
}

test("coordinator reserves exact tested SHA and a draft, then emits reusable-build inputs", t => {
  const r = prepareFixture(t)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.output, `tag=v0.7.64\nsha=${"a".repeat(40)}\n`)
  assert.ok(
    r.calls.some(
      c =>
        c.includes("ref=refs/tags/v0.7.64") &&
        c.includes(`sha=${"a".repeat(40)}`)
    )
  )
  const draft = r.calls.find(c => c[0] === "gh" && c[1] === "release")
  assert.ok(draft.includes("--draft"))
  assert.ok(draft.includes("--verify-tag"))
  assert.equal(draft.at(-1), "v0.7.63")
})
test("coordinator skips superseded main heads before reading releases or writing anything", t => {
  const r = prepareFixture(t, { main: "b".repeat(40) })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.output, "")
  assert.equal(r.calls.filter(c => c[0] === "gh").length, 1)
})
test("coordinator makes no API writes for a non-release batch", t => {
  const r = prepareFixture(t, { messages: ["docs: explain", "ci: lint"] })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.output, "")
  assert.ok(!r.calls.some(c => c.includes("--method") || c[1] === "release"))
})
test("coordinator skips an occupied legacy npm version without moving its tag", t => {
  const r = prepareFixture(t, {
    tags: ["v0.7.63", "v0.7.64"],
    refs: { "v0.7.64^{commit}": "b".repeat(40) },
  })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.output, /tag=v0.7.65/)
  assert.ok(!r.calls.some(c => c.includes("ref=refs/tags/v0.7.64")))
})
test("coordinator retries the same draft without another ref or release write", t => {
  const r = prepareFixture(t, {
    tags: ["v0.7.63", "v0.7.64"],
    refs: { "v0.7.64^{commit}": "a".repeat(40) },
    releases: [
      release("v0.7.63"),
      release("v0.7.64", { draft: true, assets: [] }),
    ],
  })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.output, /tag=v0.7.64/)
  assert.ok(!r.calls.some(c => c.includes("--method") || c[1] === "release"))
})
test("coordinator fails closed without a desktop baseline or when tag creation fails", t => {
  for (const overrides of [
    { releases: [release("v0.7.63", { assets: [] })] },
    { apiFailure: true },
  ]) {
    const r = prepareFixture(t, overrides)
    assert.notEqual(r.status, 0)
    assert.equal(r.output, "")
    assert.ok(!r.calls.some(c => c[1] === "release"))
  }
})
test("coordinator recovers a tag reservation if draft creation previously failed", t => {
  const r = prepareFixture(t, {
    tags: ["v0.7.63", "v0.7.64"],
    refs: { "v0.7.64^{commit}": "a".repeat(40) },
  })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.output, /tag=v0.7.64/)
  assert.ok(!r.calls.some(c => c.includes("--method")))
  assert.ok(
    r.calls.some(
      c => c[1] === "release" && c.includes("v0.7.64") && c.includes("--draft")
    )
  )
})

import { load } from "js-yaml"
test("only a commit that got a tag can cancel a release that is being built", () => {
  const { concurrency, jobs } = load(
    readFileSync(
      new URL("../.github/workflows/desktop-release.yml", import.meta.url),
      "utf8"
    )
  )
  // A group on the whole workflow is entered before anything is known about the commit.
  assert.equal(concurrency, undefined)
  const inGroup = Object.entries(jobs).filter(([, job]) => job.concurrency?.["cancel-in-progress"])
  assert.deepEqual(inGroup.map(([name]) => name), ["build-and-publish"])
  assert.equal(jobs["build-and-publish"].needs, "prepare")
  assert.equal(jobs["build-and-publish"].if, "needs.prepare.outputs.tag != ''")
  assert.match(jobs.prepare.concurrency.group, /head_sha \|\| github\.sha/)
})

test("baseline accepts the published aarch64 installer name", () => {
  assert.equal(
    desktopBase([release("v0.7.54", {
      assets: assets.map(a => ({ name: a.name.replace("_arm64.dmg", "_aarch64.dmg") })),
    })], ["v0.7.54"]),
    "v0.7.54"
  )
})

test("a release that kept only its signed Mac files is complete, for the baseline and for its own commit", () => {
  const signed = release("v0.15.0", { assets: assets.map(a => ({ name: a.name.replace(/\.dmg$/, "_signed.dmg") })) })
  assert.equal(desktopBase([release("v0.14.0"), signed], ["v0.14.0", "v0.15.0"]), "v0.15.0")
  const oneMissing = release("v0.15.0", { assets: signed.assets.slice(1) })
  assert.equal(desktopBase([release("v0.14.0"), oneMissing], ["v0.14.0", "v0.15.0"]), "v0.14.0")
})

test("a merge that changes only the website is not the commit to release", t => {
  const dir = mkdtempSync(join(tmpdir(), "desktop-site-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const git = (...args) => {
    const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  /** One pull request, merged as main's pull requests are. */
  const merge = (...files) => {
    git("switch", "-q", "-c", "change")
    for (const file of files) {
      mkdirSync(join(dir, file, ".."), { recursive: true })
      writeFileSync(join(dir, file), String(Math.random()))
      git("add", file)
      git("commit", "-q", "-m", `fix: ${file}`)
    }
    git("switch", "-q", "main")
    git("merge", "-q", "--no-ff", "-m", "merge", "change")
    git("branch", "-q", "-D", "change")
    return git("rev-parse", "HEAD")
  }
  const newest = () => newestAppCommit("main", args => git(...args))
  git("init", "-q", "-b", "main")
  git("commit", "-q", "--allow-empty", "-m", "start")
  const app = merge("reference-implementation/server.ts")
  assert.equal(newest(), app)
  merge("apps/site/page.tsx")
  merge("apps/site/edge/worker.ts", "README.md", ".github/workflows/site-follow.yml")
  assert.equal(newest(), app, "the app's commit is still the one to release")
  const readme = merge("apps/console/README.md")
  assert.equal(newest(), readme, "only the README of the repository belongs to the website")
  const both = merge("apps/site/page.tsx", "package.json")
  assert.equal(newest(), both)
})

test("a pull request that changes the app says before the merge when it builds no version", t => {
  const dir = mkdtempSync(join(tmpdir(), "desktop-check-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const git = (...args) => {
    const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  git("init", "-q", "-b", "main")
  git("commit", "-q", "--allow-empty", "-m", "start")
  const change = (file, title) => {
    mkdirSync(join(dir, file, ".."), { recursive: true })
    writeFileSync(join(dir, file), String(Math.random()))
    git("add", file)
    git("commit", "-q", "-m", title)
  }
  /** The answer for one pull request with these [file, title] commits, while main went on without it. */
  const answer = (...commits) => {
    git("switch", "-q", "-c", "change", "main")
    for (const [file, title] of commits) change(file, title)
    git("switch", "-q", "main")
    change("apps/console/other.ts", "fix: something else on main")
    git("switch", "-q", "change")
    git("merge", "-q", "--no-ff", "-m", "Merge main", "main")
    const result = buildsNoVersion("main", "change", args => git(...args))
    git("switch", "-q", "main")
    git("branch", "-q", "-D", "change")
    return result
  }
  const app = "reference-implementation/server.ts"
  const silent = answer([app, "Show the list at once"], [app, "test: the list"])
  assert.match(silent, /builds no new version/)
  assert.match(silent, /fix:, feat: or perf:.*chore:, docs:, ci: or test:/)
  assert.match(silent, /^ {2}Show the list at once$/m)
  assert.doesNotMatch(silent, /the list$|Merge main/m, "names only the commits without a type")
  assert.equal(answer([app, "Show the list at once"], [app, "fix(list): show it"]), null, "one fix builds a version")
  assert.equal(answer([app, "chore: tidy"], ["docs/a.md", "docs: say it"]), null, "no version is meant")
  assert.equal(answer(["apps/site/page.tsx", "New words"], ["README.md", "More words"]), null, "the website goes out by itself")
  assert.match(answer(["apps/site/page.tsx", "docs: words"], [app, "Show it"]), /Show it/)
})

test("after a merge that changes only the website, the app's commit is released and the website's is not", t => {
  const app = "a".repeat(40)
  const site = "b".repeat(40)
  const late = prepareFixture(t, { app, main: site, sha: app })
  assert.equal(late.status, 0, late.stderr)
  assert.match(late.output, new RegExp(`sha=${app}`))
  const website = prepareFixture(t, { app, main: site, sha: site })
  assert.equal(website.status, 0, website.stderr)
  assert.equal(website.output, "")
  assert.match(website.stdout, /Only the website changed/)
  const asked = prepareFixture(t, { app, main: site, sha: site }, ["prepare"], "workflow_dispatch")
  assert.match(asked.output, new RegExp(`sha=${site}`), "a person can still release it")
})

test("a commit that a later release already contains is not released again", t => {
  const app = "a".repeat(40)
  const site = "b".repeat(40)
  const again = (later, runs) =>
    prepareFixture(t, {
      app,
      main: site,
      sha: app,
      containing: ["v0.7.64"],
      tags: ["v0.7.63", "v0.7.64"],
      refs: { "v0.7.64^{commit}": site },
      releases: [release("v0.7.63"), later],
      runs,
    })
  const draft = release("v0.7.64", { draft: true, assets: [] })
  for (const [later, runs] of [[release("v0.7.64"), undefined], [draft, ["completed", "in_progress"]], [draft, ["queued"]]]) {
    const r = again(later, runs)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.output, "")
    assert.match(r.stdout, /already part of v0\.7\.64/)
    assert.ok(!r.calls.some(c => c.includes("--method") || c[1] === "release"))
  }
  const failed = again(draft, ["completed"])
  assert.equal(failed.status, 0, failed.stderr)
  assert.equal(failed.output, `tag=v0.7.65\nsha=${app}\n`, "a draft whose build failed was never released")
  assert.ok(failed.calls.some(c => c.at(-1).includes(`event=workflow_dispatch&head_sha=${site}`)), "only the runs that a person started: this run has the same commit")
})

test("plan reads all release pages, pins origin/main and never writes", t => {
  const r = prepareFixture(t, {
    main: "b".repeat(40),
    messages: ["docs: help", "feat!: replace API"],
    releasePages: [[release("v9.0.0", { assets: [] })], [release("v0.7.63")]],
  }, ["plan"])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Target: origin\/main/)
  assert.match(r.stdout, /Desktop baseline: v0.7.63/)
  assert.match(r.stdout, /Commits since baseline: 2/)
  assert.match(r.stdout, /Next desktop version: v0.8.0/)
  assert.equal(r.output, "")
  assert.deepEqual(r.calls.filter(c => c[0] === "gh"), [[
    "gh", "api", "--paginate", "--slurp",
    "repos/PDP-Connect/data-connect/releases?per_page=100",
  ]])
  assert.ok(r.calls.some(c => c[1] === "log" && c.at(-1) === `v0.7.63..${"a".repeat(40)}`))
  assert.ok(r.calls.filter(c => c[0] === "git").every(c => ["rev-parse", "tag", "log", "ls-remote"].includes(c[1])))
})

test("plan applies occupied-tag rules and reports no-release batches", t => {
  const occupied = prepareFixture(t, {
    tags: ["v0.7.63", "v0.7.64"],
    refs: { "v0.7.64^{commit}": "b".repeat(40) },
  }, ["plan"])
  assert.equal(occupied.status, 0, occupied.stderr)
  assert.match(occupied.stdout, /Next desktop version: v0.7.65/)
  const ignored = prepareFixture(t, { messages: ["docs: help"] }, ["plan"])
  assert.equal(ignored.status, 0, ignored.stderr)
  assert.match(ignored.stdout, /Next desktop version: none/)
  assert.match(ignored.stdout, /No releasable changes since v0.7.63/)
  const empty = prepareFixture(t, { messages: [] }, ["plan"])
  assert.equal(empty.status, 0, empty.stderr)
  assert.match(empty.stdout, /Commits since baseline: 0/)
})

test("plan ignores tags belonging only to other local repositories", t => {
  const r = prepareFixture(t, {
    tags: ["v0.7.63", "v0.7.64"],
    remoteTags: ["v0.7.63"],
    refs: { "v0.7.64^{commit}": "b".repeat(40) },
  }, ["plan"])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Next desktop version: v0.7.64/)
})

test("plan handles real-sized historical commit logs above 1 MiB", t => {
  const r = prepareFixture(t, {
    messages: ["docs: history\n\n" + "x".repeat(1100000), "fix: launch"],
  }, ["plan"])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Commits since baseline: 2/)
  assert.match(r.stdout, /Next desktop version: v0.7.64/)
})

test("a release waits for both client and reference-implementation CI", () => {
  const workflow = load(
    readFileSync(
      new URL("../.github/workflows/desktop-release.yml", import.meta.url),
      "utf8"
    )
  )
  assert.deepEqual(workflow.on.workflow_run.workflows, [
    "client-tests",
    "reference-implementation",
  ])
  const steps = workflow.jobs.prepare.steps
  const gate = steps.find(s => s.id === "gate")
  for (const file of ["client-tests.yml", "reference-implementation.yml"])
    assert.match(gate.run, new RegExp(file.replace(".", "\\.")))
  assert.equal(
    steps.find(s => s.id === "prepare").if,
    "steps.gate.outputs.ready == 'true'"
  )
})

test("a same-commit prerelease, empty or incomplete release is not treated as released", t => {
  const sameCommit = (existing, version) => {
    const r = prepareFixture(t, {
      tags: ["v0.7.63", "v0.7.64"],
      refs: { "v0.7.64^{commit}": "a".repeat(40) },
      releases: [release("v0.7.63"), existing],
    }, ["plan"])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, new RegExp(`Next desktop version: ${version}`))
    return r
  }
  sameCommit(release("v0.7.64", { prerelease: true }), "v0.7.65")
  sameCommit(release("v0.7.64", { assets: [] }), "v0.7.65")
  sameCommit(release("v0.7.64", { assets: assets.slice(1) }), "v0.7.65")
})

test("publisher does not downgrade a rerun of an older full desktop release", t => {
  const r = prepareFixture(t, {
    releasePages: [[release("v0.7.63"),release("v0.9.9")], [release("v0.10.0")]],
  }, ["publish", "v0.9.9"])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(!r.calls.some(c => c[1] === "release"))
  assert.ok(r.calls[0].includes("--paginate"))
})

test("publisher makes newest completed draft public but not Latest", t => {
  const r = prepareFixture(t, { releases: [
    release("v0.9.9"),
    release("v0.10.0", { draft: true }),
    release("v9.0.0", { assets: [] }),
    release("v9.1.0", { prerelease: true }),
  ] }, ["publish", "v0.10.0"])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.calls.some(c => c[1] === "release" && c.includes("--prerelease=true") && c.includes("--latest=false")))
})

test("publisher rejects malformed tags before reading releases or editing", t => {
  const r = prepareFixture(t, {}, ["publish", "latest"])
  assert.notEqual(r.status, 0)
  assert.deepEqual(r.calls, [])
})

const waitingMarker = "<!-- dataconnect:waiting-for-signed-macos -->"
test("waiting build advances versions without losing notes from the last full release; an abandoned waiting tag stays reserved", t => {
  const r = prepareFixture(t, {
    tags: ["v0.7.63", "v0.8.0"],
    refs: {
      "v0.7.63^{commit}": "b".repeat(40),
      "v0.8.0^{commit}": "c".repeat(40),
    },
    releases: [
      release("v0.7.63"),
      release("v0.8.0", { prerelease: true, body: waitingMarker }),
    ],
  })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.output, /tag=v0.8.1/)
  assert.ok(
    r.calls.some(
      c => c[0] === "git" && c[1] === "log" && c.includes("v0.8.0..HEAD")
    )
  )
  assert.equal(
    r.calls.find(c => c[0] === "gh" && c[1] === "release").at(-1),
    "v0.7.63"
  )
})
test("same commit already has a marked waiting release and is not reserved twice", t => {
  const r = prepareFixture(t, {
    tags: ["v0.7.63", "v0.8.0"],
    refs: {
      "v0.7.63^{commit}": "b".repeat(40),
      "v0.8.0^{commit}": "a".repeat(40),
    },
    releases: [
      release("v0.7.63"),
      release("v0.8.0", { prerelease: true, body: waitingMarker }),
    ],
  })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.output, "")
  assert.ok(!r.calls.some(c => c.includes("--method") || c[1] === "release"))
})
test("publishing a draft marks it as waiting and explicitly not Latest", t => {
  const r = prepareFixture(
    t,
    {
      releases: [
        release("v0.7.63"),
        release("v0.7.64", { draft: true, body: "Original notes" }),
      ],
    },
    ["publish", "v0.7.64"]
  )
  assert.equal(r.status, 0, r.stderr)
  const edit = r.calls.find(c => c[1] === "release")
  assert.ok(edit.includes("--prerelease=true"))
  assert.ok(edit.includes("--latest=false"))
  assert.ok(
    edit.some(
      word => word.includes(waitingMarker) && word.includes("Original notes")
    )
  )
})
