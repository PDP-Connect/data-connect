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

export function nextVersion(base, messages) {
  compareVersions(base, base)
  let bump = 0
  for (const message of messages) {
    const header = /^([a-z]+)(?:\([^\r\n]+\))?(!)?: .+/.exec(message)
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

// A release loses its unsigned Mac files once the signed ones are there.
const DESKTOP_INSTALLERS = [
  /_(?:arm64|aarch64)(?:_signed)?\.dmg$/,
  /_x86_64(?:_signed)?\.dmg$/,
  /\.deb$/,
  /\.AppImage$/,
  /-setup\.exe$/,
]

// One definition of "a desktop release": published, stable, vX.Y.Z, with all
// five installers. Both the baseline and the already-released check use it.
export function isCompleteDesktopRelease(r) {
  return (
    !r.draft &&
    !r.prerelease &&
    /^v\d+\.\d+\.\d+$/.test(r.tag_name) &&
    DESKTOP_INSTALLERS.every(pattern => r.assets.some(a => pattern.test(a.name)))
  )
}

export function desktopBase(releases, reachableTags) {
  const candidates = releases.filter(
    r => isCompleteDesktopRelease(r) && reachableTags.includes(r.tag_name)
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
  const messages = git(["log", "--format=%B%x00", `${base}..${ref}`])
    .split("\0")
    .map(s => s.trim())
    .filter(Boolean)
  let version = nextVersion(base.slice(1), messages)
  const summary = { base, commitCount: messages.length }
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

// The newest commit of main that changes more than the website. A merge that changes only the website releases nothing,
// and the commit before it stays the one to release.
export const newestAppCommit = (main, run = git) =>
  run(["rev-list", "-1", "--first-parent", main, "--", ".", ...WEBSITE.map(path => `:(exclude,top)${path}`)])

function prepare() {
  const repo = process.env.GITHUB_REPOSITORY
  const sha = git(["rev-parse", "HEAD"])
  // workflow_run can complete out of order. Only the newest commit is released: by itself the newest that changes the
  // app, and on a person's request whatever main is at.
  const main = JSON.parse(gh(["api", `repos/${repo}/git/ref/heads/main`]))
    .object.sha
  let target = main
  if (process.env.GITHUB_EVENT_NAME !== "workflow_dispatch") {
    git(["fetch", "--quiet", "origin", main])
    target = newestAppCommit(main)
  }
  if (sha !== target) {
    console.log(sha === main ? "Only the website changed; nothing to release" : "Superseded by a newer main commit; skipping")
    return
  }
  const { base, version, releases, tags, reason } = releasePlan(repo, "HEAD", sha)
  if (reason) {
    console.log(reason)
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
      base,
    ])
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `tag=${tag}\nsha=${sha}\n`)
  console.log(`Release ${tag} from ${sha}; desktop baseline ${base}`)
}

// Re-read published desktop releases at publication time, not when the
// draft was reserved: an older build may be rerun after a newer publication.
function publish(tag) {
  if (!tag?.startsWith("v") || !VERSION.test(tag.slice(1)))
    throw new Error("Expected vX.Y.Z")
  const repo = process.env.GITHUB_REPOSITORY
  if (!repo) throw new Error("GITHUB_REPOSITORY is required")
  const releases = JSON.parse(
    gh(["api", "--paginate", "--slurp", `repos/${repo}/releases?per_page=100`])
  ).flat()
  const latest = !releases.some(
    r => isCompleteDesktopRelease(r) &&
      compareVersions(r.tag_name.slice(1), tag.slice(1)) > 0
  )
  gh(["release", "edit", tag, "--repo", repo, "--draft=false",
    "--prerelease=false", `--latest=${latest}`])
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv[2] === "set-version") setBuildVersion(process.argv[3])
  else if (process.argv[2] === "prepare") prepare()
  else if (process.argv[2] === "publish") publish(process.argv[3])
  else if (process.argv[2] === "plan") plan(process.argv[3])
  else
    throw new Error("Usage: desktop-release.mjs plan [ref] | prepare | publish vX.Y.Z | set-version vX.Y.Z")
}
