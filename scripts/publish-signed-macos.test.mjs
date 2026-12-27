// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { githubIo, publishSignedMacos } from "./publish-signed-macos.mjs"
import { hasWaitingMarker, WAITING_MARKER, withoutWaitingMarker } from "./desktop-release.mjs"

const COMMIT = "a".repeat(40)
const digest = n => `sha256:${String(n).repeat(64)}`
const ARM = "DataConnect_1.2.3_aarch64.dmg"
const INTEL = "DataConnect_1.2.3_x86_64.dmg"
const ARM_SIGNED = "DataConnect_1.2.3_aarch64_signed.dmg"
const INTEL_SIGNED = "DataConnect_1.2.3_x86_64_signed.dmg"

// Two in-memory releases behind the same calls the script makes to GitHub.
function world({ alreadySigned = false } = {}) {
  let id = 0
  const asset = (name, d) => ({
    id: ++id,
    name,
    state: "uploaded",
    digest: d,
    browser_download_url: `https://example.test/${name}`,
  })
  const w = {
    calls: [],
    active: [],
    runPublishes: true,
    ours: {
      tag_name: "v1.2.3",
      draft: false,
      assets: [
        asset(ARM, digest(1)),
        asset(INTEL, digest(2)),
        asset("DataConnect_1.2.3_amd64.deb", digest(3)),
        asset("app.AppImage",digest(6)),
        asset("app-setup.exe",digest(7)),
      ],
    },
    signed: {
      tag_name: "dataconnect-signed-v1.2.3",
      draft: false,
      body: [
        `Notes\n- Source commit: ${COMMIT}\n  https://example.test`,
        `- Source file: ${ARM} ${digest(1)}`,
        `- Source file: ${INTEL} ${digest(2)}`,
      ].join("\n"),
      assets: [asset(ARM, digest(4)), asset(INTEL, digest(5))],
    },
    asset,
  }
  let visible = alreadySigned
  w.io = {
    log() {},
    release: repo =>
      repo === "PDP-Connect/data-connect"
        ? w.ours && structuredClone(w.ours)
        : visible
          ? structuredClone(w.signed)
          : null,
    commit: () => COMMIT,
    activeRuns: () => w.active,
    startSigner(tag) {
      w.calls.push(`start ${tag}`)
      return "77"
    },
    waitForRun(run) {
      w.calls.push(`wait ${run}`)
      visible = w.runPublishes
    },
    async copyAsset(_from, a, _to, name) {
      w.calls.push(`add ${name}`)
      w.ours.assets.push(asset(name, a.digest))
    },
    publicDigest: async url =>
      w.ours.assets.find(a => a.browser_download_url === url).digest,
    releases:()=>[structuredClone(w.ours)],
    latest:()=>w.ours.tag_name,
    setLatest(){throw Error("unexpected Latest change")},
    updateSite(){},
    startCoreLatest: () => "88",
    waitForCoreLatest(){},
  }
  return w
}
const names = w => w.ours.assets.map(a => a.name)

test("signs, then adds both files and keeps the originals", async () => {
  const w = world()
  const originals = structuredClone(w.ours.assets)
  await publishSignedMacos("v1.2.3", w.io)
  assert.deepEqual(w.calls, [
    "start v1.2.3",
    "wait 77",
    `add ${ARM_SIGNED}`,
    `add ${INTEL_SIGNED}`,
  ])
  assert.deepEqual(w.ours.assets.slice(0, originals.length), originals)
})

test("a second run changes nothing and starts no signing", async () => {
  const w = world()
  await publishSignedMacos("v1.2.3", w.io)
  w.calls.length = 0
  const before = names(w)
  await publishSignedMacos("v1.2.3", w.io)
  assert.deepEqual(w.calls, [])
  assert.deepEqual(names(w), before)
})

test("finishes a publication that stopped after the first file", async () => {
  const w = world({ alreadySigned: true })
  w.ours.assets.push(w.asset(ARM_SIGNED, digest(4)))
  await publishSignedMacos("v1.2.3", w.io)
  assert.deepEqual(w.calls, [`add ${INTEL_SIGNED}`])
})

test("--run waits for a run that is already going", async () => {
  const w = world()
  w.active = [55]
  await publishSignedMacos("v1.2.3", w.io, "55")
  assert.equal(w.calls[0], "wait 55")
})

for (const [label, change, message, expectedCalls = []] of [
  ["another signing run is going", w => (w.active = [55]), /pass --run/],
  ["the public release is missing", w => (w.ours = null), /no published release/],
  ["the public release is a draft", w => (w.ours.draft = true), /draft/],
  ["an unsigned DMG is missing", w => w.ours.assets.shift(), /found 1/],
  [
    "the run publishes nothing",
    w => (w.runPublishes = false),
    /did not publish/,
    ["start v1.2.3", "wait 77"],
  ],
])
  test(`stops when ${label}`, async () => {
    const w = world()
    change(w)
    await assert.rejects(publishSignedMacos("v1.2.3", w.io), message)
    assert.deepEqual(w.calls, expectedCalls)
  })

for (const [label, change, message] of [
  ["was signed from another commit", w => (w.signed.body = "- Source commit: b"), /not signed from/],
  [
    "was made from another unsigned file",
    w => (w.signed.body = w.signed.body.replace(digest(2), digest(6))),
    /not say that it was made from the public DataConnect_1\.2\.3_x86_64\.dmg/,
  ],
  ["is a draft", w => (w.signed.draft = true), /unfinished draft/],
  ["has an extra file", w => w.signed.assets.push(w.asset("x.dmg", digest(6))), /expected/],
  ["lacks a file", w => w.signed.assets.pop(), /expected/],
  ["has a file without a digest", w => (w.signed.assets[0].digest = null), /no digest/],
  ["holds the unsigned file", w => (w.signed.assets[0].digest = digest(1)), /same file/],
])
  test(`adds nothing when the signer's release ${label}`, async () => {
    const w = world({ alreadySigned: true })
    change(w)
    await assert.rejects(publishSignedMacos("v1.2.3", w.io), error => {
      assert.match(error.message, message)
      assert.match(error.message, /delete it there by hand and run this again/)
      return true
    })
    assert.deepEqual(w.calls, [])
  })

test("a marker that a person left spaces around still counts, and goes when the release is full", () => {
  const body = `Notes\n\n  ${WAITING_MARKER} `
  assert.equal(hasWaitingMarker({ body }), true)
  assert.equal(withoutWaitingMarker(body), "Notes")
})

test("never replaces a different file with the same name", async () => {
  const w = world({ alreadySigned: true })
  w.ours.assets.push(w.asset(ARM_SIGNED, digest(9)))
  await assert.rejects(publishSignedMacos("v1.2.3", w.io), /not replacing/)
  assert.deepEqual(w.calls, [])
})

for (const alreadySigned of [true, false])
  test(`names an unfinished upload to remove by hand (${alreadySigned ? "signed" : "not signed yet"})`, async () => {
    const w = world({ alreadySigned })
    w.ours.assets.push({ ...w.asset(INTEL_SIGNED, null), state: "starter" })
    const before = names(w)
    await assert.rejects(publishSignedMacos("v1.2.3", w.io), {
      message:
        `An interrupted upload left an unfinished ${INTEL_SIGNED} (state "starter") on v1.2.3. ` +
        "Remove only that file by hand, then run this again: " +
        `gh release delete-asset v1.2.3 ${INTEL_SIGNED} -R PDP-Connect/data-connect`,
    })
    assert.deepEqual(w.calls, [])
    assert.deepEqual(names(w), before)
  })

// The real copy step, with a `gh` that records its arguments.
test("uploads without permission to replace a file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"))
  const log = join(dir, "calls.log")
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${log}"
if [ "$2" = download ]; then printf signed > "\${@: -1}/${ARM}"; fi
`
  )
  chmodSync(join(dir, "gh"), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path}`
  try {
    const signedDigest = `sha256:${createHash("sha256").update("signed").digest("hex")}`
    await githubIo.copyAsset("signed-tag", { name: ARM, digest: signedDigest }, "v1.2.3", ARM_SIGNED)
    const [download, upload, ...rest] = readFileSync(log, "utf8").trim().split("\n")
    const temp = download.split(" ").at(-1)
    assert.equal(
      download,
      `release download signed-tag -R vana-com/unity-surfaces -p ${ARM} -D ${temp}`
    )
    assert.equal(
      upload,
      `release upload v1.2.3 ${join(temp, ARM_SIGNED)} -R PDP-Connect/data-connect`
    )
    assert.deepEqual(rest, [])
  } finally {
    process.env.PATH = path
    rmSync(dir, { recursive: true })
  }
})

test("fails when a visitor would download other bytes", async () => {
  const w = world({ alreadySigned: true })
  w.io.publicDigest = async () => digest(8)
  await assert.rejects(publishSignedMacos("v1.2.3", w.io), /downloads as/)
})

test("fails when an original file changed meanwhile", async () => {
  const w = world({ alreadySigned: true })
  const copy = w.io.copyAsset
  w.io.copyAsset = async (...args) => {
    await copy(...args)
    w.ours.assets[2].digest = digest(7)
  }
  await assert.rejects(publishSignedMacos("v1.2.3", w.io), /amd64\.deb changed/)
})

for (const tag of ["", "1.2.3", "main", "v1.2.3; echo"])
  test(`refuses the tag ${JSON.stringify(tag)}`, () =>
    assert.rejects(publishSignedMacos(tag, world().io), /Expected a tag/))

const waitingMarker = "<!-- dataconnect:waiting-for-signed-macos -->"
function waitingWorld() {
  const w = world({ alreadySigned: true })
  Object.assign(w.ours, { prerelease: true, body: "Notes\n\n" + waitingMarker })
  const prior = {
    ...structuredClone(w.ours),
    tag_name: "v1.2.2",
    prerelease: false,
    body: "Old",
    assets: [
      ...w.ours.assets,
      w.asset(ARM_SIGNED.replace("1.2.3", "1.2.2"), digest(4)),
      w.asset(INTEL_SIGNED.replace("1.2.3", "1.2.2"), digest(5)),
    ],
  }
  w.other = [prior]
  w.latest = "v1.2.2"
  w.finalizations = []
  Object.assign(w.io, {
    releases: () => structuredClone([w.ours, ...w.other]),
    completeRelease(tag, body) {
      assert.equal(tag, w.ours.tag_name)
      w.ours.prerelease = false
      w.ours.body = body
      w.finalizations.push("full " + tag)
    },
    latest: () => w.latest,
    setLatest(tag) {
      w.latest = tag
      w.finalizations.push("latest " + tag)
    },
    updateSite() {
      w.finalizations.push("site")
    },
    startCoreLatest() {
      w.finalizations.push("server image of " + w.latest)
      return "88"
    },
    waitForCoreLatest(run) {
      w.finalizations.push("wait " + run)
    },
  })
  return w
}
test("a marked waiting version becomes full only after signed files verify, then Latest, site and server image", async () => {
  const w = waitingWorld()
  await publishSignedMacos(w.ours.tag_name, w.io)
  assert.deepEqual(w.finalizations, [
    "full v1.2.3",
    "latest v1.2.3",
    "site",
    "server image of v1.2.3",
    "wait 88",
  ])
  assert.equal(w.ours.prerelease, false)
  assert.equal(w.ours.body, "Notes")
})
test("crash after making full, before Latest, is repaired by the next invocation", async () => {
  const w = waitingWorld(),
    setLatest = w.io.setLatest
  w.io.setLatest = () => {
    throw Error("interruption")
  }
  await assert.rejects(
    publishSignedMacos(w.ours.tag_name, w.io),
    /interruption/
  )
  assert.equal(w.ours.prerelease, false)
  assert.equal(w.latest, "v1.2.2")
  w.io.setLatest = setLatest
  await publishSignedMacos(w.ours.tag_name, w.io)
  assert.equal(w.latest, w.ours.tag_name)
  assert.equal(w.finalizations.filter(x => x.startsWith("full")).length, 1)
})
test("a failed move of the server image fails the command, and the next one starts it again", async () => {
  const w = waitingWorld(),
    wait = w.io.waitForCoreLatest
  w.io.waitForCoreLatest = () => {
    throw Error("not confirmed")
  }
  await assert.rejects(
    publishSignedMacos(w.ours.tag_name, w.io),
    /not confirmed/
  )
  assert.equal(w.latest, "v1.2.3")
  w.io.waitForCoreLatest = wait
  w.finalizations.length = 0
  await publishSignedMacos(w.ours.tag_name, w.io)
  assert.deepEqual(w.finalizations, ["site", "server image of v1.2.3", "wait 88"])
})
test("late signing of N never replaces signed full N+1; unmarked historical pre-release excluded", async () => {
  const w = waitingWorld()
  const newer = { ...structuredClone(w.other[0]), tag_name: "v1.2.4" }
  for (const asset of newer.assets)
    asset.name = asset.name.replace("1.2.2", "1.2.4")
  w.other.push(newer, {
    ...structuredClone(newer),
    tag_name: "v9.0.0",
    prerelease: true,
  })
  w.latest = "v1.2.4"
  await publishSignedMacos(w.ours.tag_name, w.io)
  assert.equal(w.ours.prerelease, false)
  assert.equal(w.latest, "v1.2.4")
  assert.ok(!w.finalizations.includes("latest v1.2.3"))
})
test("an old unmarked pre-release is not promoted", async () => {
  const w = waitingWorld()
  w.ours.body = "Historic release"
  await assert.rejects(
    publishSignedMacos(w.ours.tag_name, w.io),
    /unmarked|waiting/i
  )
  assert.equal(w.ours.prerelease, true)
  assert.deepEqual(w.finalizations, [])
})

test("a concurrent Latest change is corrected once, then an error asks for a rerun", async () => {
  const w = waitingWorld()
  const real = w.io.setLatest
  let changes = 0
  w.io.setLatest = tag => {
    changes++
    real(tag)
    w.latest = "v1.2.2"
  }
  await assert.rejects(
    publishSignedMacos(w.ours.tag_name, w.io),
    /run finalize again/
  )
  assert.equal(changes, 2)
  assert.ok(!w.finalizations.includes("site"))
  assert.ok(!w.finalizations.includes("wait 88"))
})
test("failed public digest leaves the marked waiting version and old Latest", async () => {
  const w = waitingWorld()
  w.io.publicDigest = async () => digest(9)
  await assert.rejects(
    publishSignedMacos(w.ours.tag_name, w.io),
    /downloads as/
  )
  assert.equal(w.ours.prerelease, true)
  assert.equal(w.latest, "v1.2.2")
  assert.deepEqual(w.finalizations, [])
})
