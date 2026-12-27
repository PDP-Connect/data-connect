#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Adds signed, notarized macOS installers to a published desktop release:
//   node scripts/publish-signed-macos.mjs vX.Y.Z [--run <id>]
// The signing itself happens in vana-com/unity-surfaces, which holds the Apple
// credentials. This starts that workflow, waits, checks what it produced, and
// adds the files to our release. It never replaces or deletes a file, and it
// is safe to run again: finished steps are skipped. --run waits for a signing
// run that is already going instead of starting another.
// Needs `gh` signed in with write access to both repositories, and about 1 GB
// of temporary space (set TMPDIR to choose where).

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, mkdtempSync, renameSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { pathToFileURL } from "node:url"
import { hasWaitingMarker, withoutWaitingMarker, isSignedDesktopRelease, highestSignedRelease, WAITING_MARKER } from "./desktop-release.mjs"

const REPO = "PDP-Connect/data-connect"
const SIGNER_REPO = "vana-com/unity-surfaces"
const SIGNER_WORKFLOW = "sign-dataconnect-release.yml"
const CORE_LATEST_WORKFLOW = "core-latest.yml"
const TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/
const UNSIGNED_DMG = /^DataConnect_.+_(?:arm64|aarch64|x86_64)\.dmg$/
const DIGEST = /^sha256:[0-9a-f]{64}$/

export const signedName = name => name.replace(/\.dmg$/, "_signed.dmg")

export function unsignedInstallers(release) {
  if (release.draft) throw new Error(`${release.tag_name} is still a draft`)
  const dmgs = release.assets.filter(a => UNSIGNED_DMG.test(a.name))
  if (dmgs.length !== 2)
    throw new Error(
      `Expected one Apple silicon and one Intel DMG on ${release.tag_name}, found ${dmgs.length}`
    )
  return dmgs
}

// The signer publishes only after Apple accepted both files and its own
// signature, ticket and Gatekeeper checks passed. This checks that its release
// was made from the same commit and from the exact unsigned files that are on
// our release now.
export function signedInstallers(signed, release, commit) {
  if (signed.draft) throw new Error(`${signed.tag_name} is an unfinished draft`)
  if (!signed.body.split(/\r?\n/).includes(`- Source commit: ${commit}`))
    throw new Error(`${signed.tag_name} was not signed from commit ${commit}`)
  const unsigned = unsignedInstallers(release)
  const names = list => list.map(a => a.name).sort().join(", ")
  if (names(signed.assets) !== names(unsigned))
    throw new Error(
      `${signed.tag_name} has ${names(signed.assets)}; expected ${names(unsigned)}`
    )
  for (const { name, digest } of unsigned)
    if (!signed.body.split(/\r?\n/).includes(`- Source file: ${name} ${digest}`))
      throw new Error(
        `${signed.tag_name} does not say that it was made from the public ${name} (${digest})`
      )
  for (const asset of signed.assets) {
    if (!DIGEST.test(asset.digest)) throw new Error(`${asset.name} has no digest`)
    if (unsigned.some(a => a.digest === asset.digest))
      throw new Error(`${asset.name} is the same file as the unsigned one`)
  }
  return signed.assets
}

// GitHub keeps an interrupted upload as an unfinished file (state "starter")
// that blocks its name. Removing it is left to a person: we never delete.
function refuseUnfinishedUpload(release) {
  const asset = release?.assets.find(
    a => a.name.endsWith("_signed.dmg") && a.state !== "uploaded"
  )
  if (asset)
    throw new Error(
      `An interrupted upload left an unfinished ${asset.name} (state "${asset.state}") on ${release.tag_name}. ` +
        `Remove only that file by hand, then run this again: ` +
        `gh release delete-asset ${release.tag_name} ${asset.name} -R ${REPO}`
    )
  return release
}

// `io` holds every effect, so the tests run this without GitHub.
export async function publishSignedMacos(tag, io, runId) {
  if (!TAG.test(tag)) throw new Error("Expected a tag like vX.Y.Z")
  const publicRelease = () => refuseUnfinishedUpload(io.release(REPO, tag))
  const signedTag = `dataconnect-signed-${tag}`

  const before = publicRelease()
  if (!before) throw new Error(`${REPO} has no published release ${tag}`)
  unsignedInstallers(before)
  if (before.prerelease && !hasWaitingMarker(before))
    throw new Error(
      `${tag} is an unmarked historical prerelease; not finalizing it. ` +
        `If it is a new build whose notes lost the line ${WAITING_MARKER}, put that line back and run this again`
    )
  const commit = io.commit(REPO, tag)

  let signed = io.release(SIGNER_REPO, signedTag)
  if (!signed) {
    if (!runId) {
      // The run list does not show which tag a run is for, and a second run
      // costs paid Mac time, so never start one next to another.
      const active = io.activeRuns()
      if (active.length)
        throw new Error(
          `Signing run ${active.join(", ")} is still going. If it is for ${tag}, pass --run <id>; otherwise wait for it.`
        )
      runId = io.startSigner(tag)
    }
    io.log(`Waiting for https://github.com/${SIGNER_REPO}/actions/runs/${runId}`)
    io.waitForRun(runId)
    signed = io.release(SIGNER_REPO, signedTag)
    if (!signed) throw new Error(`Run ${runId} did not publish ${signedTag}`)
  }

  let assets
  try {
    assets = signedInstallers(signed, before, commit)
  } catch (error) {
    throw new Error(
      `${error.message}. No rerun can use this signed release. Look at it in ${SIGNER_REPO}; ` +
        `if no signing is running and it is from an earlier try, delete it there by hand and run this again to sign anew`
    )
  }
  for (const asset of assets) {
    const name = signedName(asset.name)
    const find = () => publicRelease().assets.find(a => a.name === name)
    const existing = find()
    if (existing && existing.digest !== asset.digest)
      throw new Error(`${tag} already has a different ${name}; not replacing it`)
    if (!existing) await io.copyAsset(signedTag, asset, tag, name)

    const published = find()
    const actual = published && (await io.publicDigest(published.browser_download_url))
    if (actual !== asset.digest)
      throw new Error(`${name} downloads as ${actual}, expected ${asset.digest}`)
    io.log(`${published.browser_download_url} ${actual}`)
  }

  const after = publicRelease().assets
  for (const old of before.assets)
    if (!after.some(a => a.id === old.id && a.digest === old.digest))
      throw new Error(`${old.name} changed on ${tag} during publication`)

  // Complete only after both public downloads verified. A crash after this
  // edit is recoverable because a full release still goes through promotion.
  const current = publicRelease()
  if (!isSignedDesktopRelease({ ...current, prerelease: false }))
    throw new Error(`${tag} has no full verified installer set; not finalizing`)
  if (current.prerelease) {
    if (!hasWaitingMarker(current))
      throw new Error(`${tag} lost its waiting marker`)
    io.completeRelease(tag, withoutWaitingMarker(current.body))
  }
  const choose = () => highestSignedRelease(io.releases())
  const repair = () => {
    const target = choose()
    if (!target)
      throw new Error("No fully signed desktop release; run finalize again")
    if (io.latest() !== target) io.setLatest(target)
  }
  repair()
  if (io.latest() !== choose()) repair()
  if (io.latest() !== choose())
    throw new Error("Latest changed during promotion; run finalize again")
  // Reruns also re-request the site build: a prior dispatch may have failed
  // after Latest was repaired. The site reads the current Latest, not tag.
  io.updateSite()
  // Last, because this one is waited for: people who follow `core:latest` get
  // the version that is Latest now, and a failure stops this command loudly.
  io.waitForCoreLatest(io.startCoreLatest())
}

const gh = (args, options) =>
  execFileSync("gh", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...options })

const startedRun = (output, hint) => {
  const id = /\/actions\/runs\/(\d+)/.exec(output)?.[1]
  if (!id) throw new Error(hint)
  return id
}
const watchRun = (repo, id, seconds) =>
  gh(["run", "watch", String(id), "-R", repo, "--exit-status", "--compact", "--interval", String(seconds)], {
    stdio: "inherit",
  })

async function sha256(stream) {
  const hash = createHash("sha256")
  for await (const chunk of stream) hash.update(chunk)
  return `sha256:${hash.digest("hex")}`
}

export const githubIo = {
  log: console.log,
  // Only "Not Found" means there is no release; any other error stops us.
  release(repo, tag) {
    try {
      return JSON.parse(
        gh(["api", `repos/${repo}/releases/tags/${tag}`], { stdio: "pipe" })
      )
    } catch (error) {
      if (/HTTP 404/.test(error.stderr)) return null
      throw error
    }
  },
  releases: () => JSON.parse(gh(["api", "--paginate", "--slurp", `repos/${REPO}/releases?per_page=100`])).flat(),
  completeRelease: (tag, body) => gh(["release", "edit", tag, "-R", REPO, "--draft=false", "--prerelease=false", "--latest=false", "--notes", body]),
  latest: () => {
    try { return JSON.parse(gh(["api", `repos/${REPO}/releases/latest`], {stdio:"pipe"})).tag_name }
    catch(error) { if (/HTTP 404/.test(error.stderr)) return null; throw error }
  },
  setLatest: tag => gh(["release", "edit", tag, "-R", REPO, "--latest=true"]),
  updateSite: () => gh(["workflow", "run", "site-follow.yml", "-R", REPO, "--ref", "main", "-f", "dry_run=false"]),
  startCoreLatest: () =>
    startedRun(
      gh(["workflow", "run", CORE_LATEST_WORKFLOW, "-R", REPO, "--ref", "main"]),
      `${CORE_LATEST_WORKFLOW} started, but gh did not report the run. Look at it in ${REPO}.`
    ),
  waitForCoreLatest(id) {
    try {
      watchRun(REPO, id, 10)
    } catch {
      throw new Error(
        `The release is Latest, but core:latest was not confirmed. Read https://github.com/${REPO}/actions/runs/${id}, then run this again`
      )
    }
  },
  commit: (repo, tag) =>
    gh(["api", `repos/${repo}/commits/tags/${tag}`, "--jq", ".sha"]).trim(),
  activeRuns: () =>
    JSON.parse(
      gh(["run", "list", "-R", SIGNER_REPO, "-w", SIGNER_WORKFLOW, "--json", "databaseId,status"])
    )
      .filter(run => run.status !== "completed")
      .map(run => run.databaseId),
  startSigner(tag) {
    const output = gh([
      "workflow", "run", SIGNER_WORKFLOW, "-R", SIGNER_REPO, "--ref", "main", "-f", `tag=${tag}`,
    ])
    return startedRun(output, "Signing started, but gh did not report the run. Find its id and pass --run <id>.")
  },
  waitForRun: id => watchRun(SIGNER_REPO, id, 60),
  async copyAsset(fromTag, asset, toTag, name) {
    const dir = mkdtempSync(join(tmpdir(), "signed-macos-"))
    try {
      gh(["release", "download", fromTag, "-R", SIGNER_REPO, "-p", asset.name, "-D", dir])
      const file = join(dir, name)
      renameSync(join(dir, asset.name), file)
      const actual = await sha256(createReadStream(file))
      if (actual !== asset.digest)
        throw new Error(`${asset.name} downloaded as ${actual}, expected ${asset.digest}`)
      // Without --clobber, gh refuses to replace an existing file.
      gh(["release", "upload", toTag, file, "-R", REPO])
    } finally {
      rmSync(dir, { recursive: true })
    }
  },
  // No credentials: this is the download a visitor gets.
  async publicDigest(url) {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${url} answered ${response.status}`)
    return sha256(Readable.fromWeb(response.body))
  },
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [tag = "", flag, runId, ...rest] = process.argv.slice(2)
  if (rest.length || (flag && (flag !== "--run" || !/^\d+$/.test(runId ?? "")))) {
    console.error("Usage: node scripts/publish-signed-macos.mjs vX.Y.Z [--run <id>]")
    process.exit(2)
  }
  try {
    await publishSignedMacos(tag, githubIo, runId)
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
