// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The page, the Settings row and Home read one /state answer. Here that answer comes from the server's own route
// and /state handler, paused in each phase of the startup check of an address left on: all three surfaces say the
// same words in every phase, and none of them says it is checking once the check is over or after it failed.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
} from "node:fs"
import { writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import test from "node:test"
import { ReachabilityError } from "../../../../../../reference-implementation/server/reachability/approvals.ts"
import {
  RemoteAccessRoute,
  type RouteGate,
} from "../../../../../../reference-implementation/server/reachability/remote-access-route.ts"
import { mountOwnerReachability } from "../../../../../../reference-implementation/server/routes/owner-reachability.ts"
import {
  scriptedRouteLibrary,
  snapshotOf,
} from "../../../../../../reference-implementation/test/helpers/scripted-route-library.ts"
import { remoteAccessRowWords } from "./remote-access-summary.ts"
import { remoteAccessView, type StateAnswer } from "./remote-access-view.ts"
import {
  CHECKING_WHAT_WAS_LEFT_ON,
  stayOnForDisplay,
  stayOnWords,
} from "./stay-on-status.ts"

const dates = { language: "en", zone: 0 }
const WAY = "fixture:session"

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

/** One phase of the check: the test learns when the route reaches it, and lets it go on. */
function phase() {
  const reached = deferred()
  const go = deferred()
  return {
    go: go.resolve,
    pass: async () => {
      reached.resolve()
      await go.promise
    },
    reached: reached.promise,
  }
}

/** GET /v1/owner/reachability/state, answered by the server's handler over this route. */
async function stateOf(route: RemoteAccessRoute): Promise<StateAnswer> {
  let get:
    ((request: unknown, response: unknown) => Promise<unknown>) | undefined
  const allow = () => undefined
  mountOwnerReachability(
    {
      get: (path: string, ...args: unknown[]) =>
        void (path.endsWith("/state") && (get = args.at(-1) as never)),
      post: () => undefined,
    } as never,
    {
      requireAdmin: allow,
      requireAdminBearer: allow,
      requireOwner: allow,
      requireToken: allow,
      service: route,
    }
  )
  let sent: { data?: unknown } = {}
  const res = {
    json: (value: unknown) => void (sent = value as typeof sent),
    setHeader() {},
    status: () => res,
  }
  await get!({ body: undefined, params: {}, query: {} }, res)
  return sent.data as StateAnswer
}

/** What the page headline, the Settings row and Home say for one /state answer. */
async function surfaces(route: RemoteAccessRoute) {
  const data = await stateOf(route)
  const page = remoteAccessView({
    state: data,
    ways: null,
    now: Date.now(),
    dates,
  })
  return {
    home: stayOnWords(stayOnForDisplay(data), dates)?.headline ?? null,
    page: page.screen === "off" ? page.headline : page.screen,
    settings: remoteAccessRowWords({ ok: true, data }, dates),
  }
}

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "stay-on-parity-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  mkdirSync(join(root, "reachability"))
  return join(root, "reachability", "remote-access-way.json")
}

const CHECKING = {
  home: CHECKING_WHAT_WAS_LEFT_ON,
  page: CHECKING_WHAT_WAS_LEFT_ON,
  settings: CHECKING_WHAT_WAS_LEFT_ON,
}

test("through every phase of the startup check of an address left on, the page, Settings and Home say the same words", async t => {
  const wayFile = scratch(t)
  // The saved way is a pipe: reading it waits until the test writes the way, so that phase can be seen.
  execFileSync("mkfifo", [wayFile])
  try {
    await walkTheCheck(t, wayFile)
  } finally {
    // A failed assertion must not leave the route's read of the pipe waiting, or the test file never ends.
    try {
      const writer = openSync(
        wayFile,
        constants.O_WRONLY | constants.O_NONBLOCK
      )
      closeSync(writer)
    } catch {
      // No reader waits (ENXIO), or the pipe was already replaced by the saved way: nothing to release.
    }
  }
})

async function walkTheCheck(t: TestContext, wayFile: string) {
  const settling = phase()
  const preparing = phase()
  const waiting = phase()
  const opening = phase()
  let settles = 0
  const { library } = scriptedRouteLibrary({
    settle: async () => {
      if (++settles === 1) await settling.pass()
      return snapshotOf({ exposure: "unknown", intent: "on" })
    },
  })
  let targets = 0
  const gate: RouteGate = {
    prepare: () => preparing.pass(),
    currentTarget: async () => {
      targets++
      // The first ask finds the window not up yet; the wait asks again; opening asks once more.
      if (targets === 1) {
        await waiting.pass()
        throw new ReachabilityError("host_supervisor_unavailable")
      }
      if (targets === 3) await opening.pass()
      return "127.0.0.1:8765"
    },
  }
  const route = new RemoteAccessRoute(library, {
    gate,
    owner: "fixture-owner",
    targetWait: { attempts: 5, pauseMs: 2 },
    wayFile,
  })
  t.after(() => route.release(1000).catch(() => undefined))

  assert.deepEqual(await surfaces(route), CHECKING, "before the check starts")
  const booting = route.boot()

  await settling.reached
  assert.deepEqual(await surfaces(route), CHECKING, "settling what was left")
  settling.go()

  // Reading the saved way: it cannot go past the pipe, so it is still there after other work has run.
  await new Promise(done => setTimeout(done, 50))
  assert.equal(settles, 1)
  assert.deepEqual(await surfaces(route), CHECKING, "reading the saved way")
  await writeFile(
    wayFile,
    JSON.stringify({
      address: "https://first.example",
      need: "internet",
      way: WAY,
    })
  )

  await preparing.reached
  assert.deepEqual(await surfaces(route), CHECKING, "checking the gates")
  preparing.go()

  await waiting.reached
  assert.deepEqual(
    await surfaces(route),
    CHECKING,
    "waiting for this computer's window"
  )
  waiting.go()

  await opening.reached
  assert.deepEqual(await surfaces(route), CHECKING, "opening the route")
  opening.go()

  await booting
  const after = await surfaces(route)
  assert.ok(
    Object.values(after).every(words => words !== CHECKING_WHAT_WAS_LEFT_ON),
    "the check is over: no surface says it is checking"
  )
  assert.equal(
    after.home,
    after.settings,
    "Home and Settings still say the same words"
  )
}

test("a startup check that failed is not one in progress: no surface says it is checking", async t => {
  const wayFile = scratch(t)
  await writeFile(
    wayFile,
    JSON.stringify({
      address: "https://first.example",
      need: "internet",
      way: WAY,
    })
  )
  const { library } = scriptedRouteLibrary({
    settle: async () =>
      Promise.reject(
        Object.assign(new Error("journal unreadable"), { code: "cleanup_debt" })
      ),
  })
  const gate: RouteGate = {
    currentTarget: async () => "127.0.0.1:8765",
    prepare: async () => undefined,
  }
  const route = new RemoteAccessRoute(library, {
    gate,
    owner: "fixture-owner",
    wayFile,
  })
  await assert.rejects(route.boot(), { code: "cleanup_debt" })
  const data = await stateOf(route)
  assert.equal(data.exposure, "unknown", "a failed check rules nothing out")
  const words = await surfaces(route)
  assert.ok(
    Object.values(words).every(said => said !== CHECKING_WHAT_WAS_LEFT_ON),
    JSON.stringify(words)
  )
})
