// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mock, test } from "node:test"

// A stand-in RI that answers GET /owner/sessions as the test sets it.
let answer: { status: number; body?: unknown } = { status: 200, body: { isAdmin: true } }
const ri = createServer((_request, response) => {
  response.statusCode = answer.status
  response.setHeader("Content-Type", "application/json")
  response.end(JSON.stringify(answer.body ?? {}))
})

let loaded: Promise<typeof import("./owner-sessions-data.ts")> | null = null

function load(): Promise<typeof import("./owner-sessions-data.ts")> {
  loaded ??= (async () => {
    await new Promise<void>(resolve => ri.listen(0, "127.0.0.1", resolve))
    const riUrl = `http://127.0.0.1:${(ri.address() as AddressInfo).port}`
    mock.module("server-only", { namedExports: {} })
    mock.module("next/navigation", { namedExports: { unstable_rethrow: () => {} } })
    mock.module(new URL("../lib/dashboard-access.ts", import.meta.url).href, {
      namedExports: { requireDashboardAccess: async () => {} },
    })
    mock.module(new URL("../lib/login-redirect.ts", import.meta.url).href, {
      namedExports: { redirectToOwnerLogin: async () => { throw new Error("unexpected login redirect") } },
    })
    mock.module(new URL("../lib/owner-token.ts", import.meta.url).href, {
      namedExports: {
        getAsInternalUrl: () => riUrl,
        withOwnerSessionCookie: async (init: RequestInit = {}) => init,
      },
    })
    return await import("./owner-sessions-data.ts")
  })()
  return loaded
}

test.after(() => ri.close())

test("who may change the install for everyone: an admin, or the lone owner of an install with sign-in off", async () => {
  const { personMayChangeInstall } = await load()
  answer = { status: 200, body: { isAdmin: true, sessions: [], bearers: [] } }
  assert.equal(await personMayChangeInstall(), true, "an admin")
  answer = { status: 200, body: { isAdmin: false, sessions: [], bearers: [] } }
  assert.equal(await personMayChangeInstall(), false, "a member")
  answer = { status: 404, body: { error: { code: "owner_sessions_disabled", message: "Owner sessions are not enabled." } } }
  assert.equal(await personMayChangeInstall(), true, "the lone owner with sign-in off: the server treats them as the admin")
  answer = { status: 404 }
  assert.equal(await personMayChangeInstall(), false, "a 404 that does not say sign-in is off fails closed")
  answer = { status: 500 }
  assert.equal(await personMayChangeInstall(), false, "a read that fails answers no")
})

test("the data source updates page asks the same question as the source and list pages", async () => {
  const { readFile } = await import("node:fs/promises")
  const page = await readFile(new URL("./data-source-updates/page.tsx", import.meta.url), "utf8")
  assert.match(page, /if \(!\(await personMayChangeInstall\(\)\)\) notFound\(\);/)
  assert.doesNotMatch(page, /loadOwnerSessionInventory\(\)\)\.isAdmin/)
})
