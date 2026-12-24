// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { publishSignedMacos } from "./publish-signed-macos.mjs"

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
      ],
    },
    signed: {
      tag_name: "dataconnect-signed-v1.2.3",
      draft: false,
      body: `Notes\n- Source commit: ${COMMIT}\n  https://example.test`,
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
  assert.deepEqual(w.ours.assets.slice(0, 3), originals)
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
  ["is a draft", w => (w.signed.draft = true), /unfinished draft/],
  ["has an extra file", w => w.signed.assets.push(w.asset("x.dmg", digest(6))), /expected/],
  ["lacks a file", w => w.signed.assets.pop(), /expected/],
  ["has a file without a digest", w => (w.signed.assets[0].digest = null), /no digest/],
  ["holds the unsigned file", w => (w.signed.assets[0].digest = digest(1)), /same file/],
])
  test(`adds nothing when the signer's release ${label}`, async () => {
    const w = world({ alreadySigned: true })
    change(w)
    await assert.rejects(publishSignedMacos("v1.2.3", w.io), message)
    assert.deepEqual(w.calls, [])
  })

test("never replaces a different file with the same name", async () => {
  const w = world({ alreadySigned: true })
  w.ours.assets.push(w.asset(ARM_SIGNED, digest(9)))
  await assert.rejects(publishSignedMacos("v1.2.3", w.io), /not replacing/)
  assert.deepEqual(w.calls, [])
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
