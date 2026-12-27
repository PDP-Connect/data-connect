#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { setProductVersion } from "./product-version.mjs"

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
export function compareVersions(a, b) {
  if (!VERSION.test(a) || !VERSION.test(b))
    throw new Error("Expected stable X.Y.Z versions")
  const right = b.split(".").map(Number)
  for (const [i, n] of a.split(".").map(Number).entries()) {
    if (n !== right[i]) return n > right[i] ? 1 : -1
  }
  return 0
}

// type(scope)!: words, as Conventional Commits writes a title.
const TYPED = /^([a-z]+)(?:\([^\r\n]+\))?(!)?: .+/

export function nextVersion(base, messages) {
  compareVersions(base, base)
  let bump = 0
  for (const message of messages) {
    const header = TYPED.exec(message)
    if (!header) continue
    // Explicit breaking markers override the ordinary non-release types.
    if (header[2] || /^BREAKING[ -]CHANGE: \S/m.test(message)) bump = 3
    else if (header[1] === "feat") bump = Math.max(bump, 2)
    else if (["fix", "perf"].includes(header[1])) bump = Math.max(bump, 1)
  }
  if (!bump) return null
  const [major, minor, patch] = base.split(".").map(Number)
  // SemVer item 4: while major is 0, anything may change, so a breaking
  // change bumps minor. Moving to 1.0.0 is a deliberate owner decision, made
  // by publishing 1.0.0, not something a commit message triggers.
  if (bump === 3 && major === 0) bump = 2
  return bump === 3
    ? `${major + 1}.0.0`
    : bump === 2
      ? `${major}.${minor + 1}.0`
      : `${major}.${minor}.${patch + 1}`
}

// Historical full releases may contain unsigned or signed Mac files.
const DESKTOP_INSTALLERS = [
  /_(?:arm64|aarch64)(?:_signed)?\.dmg$/,
  /_x86_64(?:_signed)?\.dmg$/,
  /\.deb$/,
  /\.AppImage$/,
  /-setup\.exe$/,
]

export const WAITING_MARKER = "<!-- dataconnect:waiting-for-signed-macos -->"
export const hasWaitingMarker = r =>
  (r.body ?? "").split(/\r?\n/).some(line => line.trim() === WAITING_MARKER)
const withWaitingMarker = body =>
  [withoutWaitingMarker(body), WAITING_MARKER].filter(Boolean).join("\n\n")
export const withoutWaitingMarker = body =>
  (body ?? "")
    .split(/\r?\n/)
    .filter(line => line.trim() !== WAITING_MARKER)
    .join("\n")
    .trimEnd()
const hasInstallers = r =>
  r.tag_name?.startsWith("v") &&
  VERSION.test(r.tag_name.slice(1)) &&
  DESKTOP_INSTALLERS.every(pattern => r.assets.some(a => pattern.test(a.name)))
export const isWaitingDesktopRelease = r =>
  !r.draft && r.prerelease && hasWaitingMarker(r) && hasInstallers(r)
export const isSignedDesktopRelease = r =>
  isCompleteDesktopRelease(r) &&
  [/_(?:arm64|aarch64)_signed\.dmg$/, /_x86_64_signed\.dmg$/].every(pattern =>
    r.assets.some(
      a =>
        a.state === "uploaded" &&
        a.name.startsWith(`DataConnect_${r.tag_name.slice(1)}_`) &&
        pattern.test(a.name)
    )
  )
export function highestSignedRelease(releases) {
  return releases
    .filter(isSignedDesktopRelease)
    .sort((a, b) =>
      compareVersions(b.tag_name.slice(1), a.tag_name.slice(1))
    )[0]?.tag_name
}
// One definition of a historical/full desktop release: published stable vX.Y.Z with five installers.
export function isCompleteDesktopRelease(r) {
  return !r.draft && !r.prerelease && hasInstallers(r)
}

export function desktopBase(releases, reachableTags, includeWaiting = true) {
  const candidates = releases.filter(
    r => (isCompleteDesktopRelease(r) || (includeWaiting && isWaitingDesktopRelease(r))) && reachableTags.includes(r.tag_name)
  )
  candidates.sort((a, b) =>
    compareVersions(b.tag_name.slice(1), a.tag_name.slice(1))
  )
  if (!candidates.length)
    throw new Error(
      "No reachable published desktop release with all five installers; inspect release history before seeding a baseline"
    )
  return candidates[0].tag_name
}

export function setBuildVersion(tag, root = ".") {
  if (!tag.startsWith("v") || !VERSION.test(tag.slice(1)))
    throw new Error("Expected vX.Y.Z")
  setProductVersion(tag.slice(1), root)
}

const git = args =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trim()
const gh = args =>
  execFileSync("gh", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trim()

// Both modes use the same history and occupied-tag rules. Only prepare writes.
function releasePlan(repo, ref, sha) {
  const releases = JSON.parse(
    gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${repo}/releases?per_page=100`,
    ])
  ).flat()
  const reachable = git(["tag", "--merged", ref]).split("\n")
  const base = desktopBase(releases, reachable)
  const notesBase = desktopBase(releases, reachable, false)
  const messages = git(["log", "--format=%B%x00", `${base}..${ref}`])
    .split("\0")
    .map(s => s.trim())
    .filter(Boolean)
  let version = nextVersion(base.slice(1), messages)
  const summary = { base, notesBase, commitCount: messages.length }
  if (!version) return { ...summary, reason: `No releasable changes since ${base}` }
  // A shared local checkout can contain tags from other repositories. Reserve
  // only names present on origin; prefer peeled SHAs for annotated tags.
  const remoteTags = new Map()
  for (const line of git(["ls-remote", "--tags", "origin"]).split("\n")) {
    const [tagSha, refName] = line.split(/\s+/)
    if (!refName) continue
    const tag = refName.replace(/^refs\/tags\//, "").replace(/\^\{\}$/, "")
    if (!remoteTags.has(tag) || refName.endsWith("^{}")) remoteTags.set(tag, tagSha)
  }
  const tags = new Set(remoteTags.keys())
  // A complete or waiting build at this exact commit is never built twice.
  // Restrict to reachable actual origin tags; the waiting version might not
  // equal the next version computed from that very build.
  if (releases.some(r => reachable.includes(r.tag_name) &&
      remoteTags.get(r.tag_name) === sha &&
      (isWaitingDesktopRelease(r) || isCompleteDesktopRelease(r))))
    return { ...summary, reason: "This commit is already released or waiting for signing" }
  // Legacy npm tags and abandoned drafts must never be moved or overwritten.
  while (tags.has(`v${version}`)) {
    const tagSha = remoteTags.get(`v${version}`)
    const existing = releases.find(r => r.tag_name === `v${version}`)
    if (tagSha === sha && (!existing || existing.draft)) break // recover tag-only reservations too
    if (tagSha === sha && existing && isCompleteDesktopRelease(existing)) {
      return { ...summary, reason: "This commit is already released" }
    }
    // A published prerelease, an empty npm release or a desktop release with
    // missing installers at this commit is not a desktop release. Its tag is
    // immutable, so take the next unused version.
    version = nextVersion(version, ["fix: reserve the next unused version"])
  }
  return { ...summary, version, releases, tags }
}

function plan(ref = "origin/main") {
  const repo = process.env.GITHUB_REPOSITORY || "PDP-Connect/data-connect"
  const sha = git(["rev-parse", `${ref}^{commit}`])
  const result = releasePlan(repo, sha, sha)
  console.log(`Target: ${ref} (${sha})`)
  console.log(`Desktop baseline: ${result.base}`)
  console.log(`Commits since baseline: ${result.commitCount}`)
  console.log(`Next desktop version: ${result.version ? `v${result.version}` : "none"}`)
  if (result.reason) console.log(result.reason)
}

// What a change of the website's words or looks touches, and no installer or image is made from.
const WEBSITE = ["apps/site", "README.md", ".github/workflows/site-follow.yml"]
const outsideWebsite = ["--", ".", ...WEBSITE.map(path => `:(exclude,top)${path}`)]

// The newest commit of main that changes more than the website. A merge that changes only the website releases nothing,
// and the commit before it stays the one to release.
export const newestAppCommit = (main, run = git) =>
  run(["rev-list", "-1", "--first-parent", main, ...outsideWebsite])

// Before a merge into main: says so when nobody would get what it changes. Null means that a version is built, that only
// the website changed, or that every commit says with its type (chore:, docs:, ci:, test: …) that no version is meant.
export function buildsNoVersion(base, head, run = git) {
  const range = `${base}..${head}`
  const messages = (...options) =>
    run(["log", ...options, "--format=%B%x00", range]).split("\0").map(s => s.trim()).filter(Boolean)
  if (nextVersion("0.0.0", messages())) return null
  if (!run(["diff", "--name-only", `${base}...${head}`, ...outsideWebsite])) return null
  const untyped = messages("--no-merges").filter(message => !TYPED.test(message))
  if (!untyped.length) return null
  return [
    "Merging this builds no new version of DataConnect, so nobody gets the change. " +
      "Title one commit fix:, feat: or perf:, or every commit chore:, docs:, ci: or test: if no version is meant.",
    "Commits without a type:",
    ...untyped.map(message => `  ${message.split("\n", 1)[0]}`),
  ].join("\n")
}

function checkPullRequest(base, head) {
  if (!base || !head) throw new Error("Usage: desktop-release.mjs check BASE HEAD")
  const problem = buildsNoVersion(base, head)
  if (!problem) return console.log("A version is built, or none is meant.")
  const [first, ...rest] = problem.split("\n")
  console.log(`::error::${first}`)
  console.log(rest.join("\n"))
  process.exitCode = 1
}

function prepare() {
  const repo = process.env.GITHUB_REPOSITORY
  const sha = git(["rev-parse", "HEAD"])
  // workflow_run can complete out of order. Only the newest commit is released: by itself the newest that changes the
  // app, and on a person's request whatever main is at.
  const main = JSON.parse(gh(["api", `repos/${repo}/git/ref/heads/main`]))
    .object.sha
  let target = main
  if (process.env.GITHUB_EVENT_NAME !== "workflow_dispatch") {
    git(["fetch", "--quiet", "--tags", "origin", main])
    target = newestAppCommit(main)
  }
  if (sha !== target) {
    console.log(sha === main ? "Only the website changed; nothing to release" : "Superseded by a newer main commit; skipping")
    return
  }
  const { base, notesBase, version, releases, tags, reason } = releasePlan(repo, "HEAD", sha)
  if (reason) {
    console.log(reason)
    return
  }
  // A person can release a later commit that changes only the website. When the checks of this commit are run again
  // after that, it must not become a second release, or the newest one made from older code. A draft that no build is
  // working on any more was never released, so it does not count.
  const isBuilding = commit =>
    JSON.parse(gh(["api", `repos/${repo}/actions/workflows/desktop-release.yml/runs?event=workflow_dispatch&head_sha=${commit}&per_page=100`]))
      .workflow_runs.some(run => run.status !== "completed")
  const containsThis = tag => {
    const existing = tag.startsWith("v") && releases.find(r => r.tag_name === tag)
    if (!existing) return false
    const commit = git(["rev-parse", `${tag}^{commit}`])
    return commit !== sha && (!existing.draft || isBuilding(commit))
  }
  const later = git(["tag", "--contains", sha])
    .split("\n")
    .find(containsThis)
  if (later) {
    console.log(`This commit is already part of ${later}`)
    return
  }
  const tag = `v${version}`
  if (!tags.has(tag)) {
    gh([
      "api",
      "--method",
      "POST",
      `repos/${repo}/git/refs`,
      "-f",
      `ref=refs/tags/${tag}`,
      "-f",
      `sha=${sha}`,
    ])
  }
  if (!releases.some(r => r.tag_name === tag)) {
    gh([
      "release",
      "create",
      tag,
      "--repo",
      repo,
      "--verify-tag",
      "--draft",
      "--title",
      `DataConnect ${tag}`,
      "--generate-notes",
      "--notes-start-tag",
      notesBase,
    ])
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `tag=${tag}\nsha=${sha}\n`)
  console.log(`Release ${tag} from ${sha}; desktop baseline ${base}`)
}

// Publish the completed build where the signer can fetch it, but do not
// make it Latest. An already-published waiting or full release stays as-is.
function publish(tag) {
  if (!tag?.startsWith("v") || !VERSION.test(tag.slice(1)))
    throw new Error("Expected vX.Y.Z")
  const repo = process.env.GITHUB_REPOSITORY
  if (!repo) throw new Error("GITHUB_REPOSITORY is required")
  const releases = JSON.parse(
    gh(["api", "--paginate", "--slurp", `repos/${repo}/releases?per_page=100`])
  ).flat()
  const release = releases.find(r => r.tag_name === tag)
  if (!release) throw new Error(`No reserved release ${tag}`)
  if (isWaitingDesktopRelease(release) || isCompleteDesktopRelease(release)) return
  if (!release.draft || !hasInstallers(release)) throw new Error(`Incomplete or unmarked release ${tag}`)
  gh(["release", "edit", tag, "--repo", repo, "--draft=false",
    "--prerelease=true", "--latest=false", "--notes", withWaitingMarker(release.body)])
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv[2] === "set-version") setBuildVersion(process.argv[3])
  else if (process.argv[2] === "prepare") prepare()
  else if (process.argv[2] === "publish") publish(process.argv[3])
  else if (process.argv[2] === "plan") plan(process.argv[3])
  else if (process.argv[2] === "check") checkPullRequest(process.argv[3], process.argv[4])
  else
    throw new Error("Usage: desktop-release.mjs plan [ref] | check BASE HEAD | prepare | publish vX.Y.Z | set-version vX.Y.Z")
}
