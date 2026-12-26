// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { afterEach, test } from "node:test"
import {
  StepError,
  addSourceAndReadRecord,
  describeAnswer,
  findSourceAfterRestart,
  pickRelease,
} from "./add-source-acceptance.mjs"

const PASSWORD = "a-made-up-owner-password"
const DIGEST = `sha256:${"a".repeat(64)}`
const RELEASE = {
  connector_key: "whatsapp",
  digest: DIGEST,
  version: "1.0.0",
  latest: true,
  tier: "supported",
}
const MESSAGE = "Made-up message for the release check"
const ARTIFACT = {
  connection_id: "cin_1",
  status: "staged",
  next_step: {
    kind: "run_connection",
    method: "POST",
    url: "/_ref/connections/cin_1/run",
    body: { run_admission: "setup" },
  },
}
const unreachable = {
  status: 503,
  body: { error: { code: "registry_unreachable", message: "Try later." } },
}
const FAST = { poll: 1, registryRetry: 1 }

let server
afterEach(() => server?.close())

// An app that adds the source. A route given as a list answers in order and
// then repeats its last answer.
async function run(routes = {}, limits = {}, check = addSourceAndReadRecord) {
  const answers = {
    "GET /owner/login": {
      cookie: "pdpp_owner_csrf=token; Path=/",
      body: '<input name="_csrf" value="token">',
    },
    "POST /owner/login": { status: 302, cookie: "session=1; HttpOnly" },
    "POST /oauth/register": { status: 201, body: { client_id: "c" } },
    "POST /oauth/device_authorization": {
      body: { user_code: "U", device_code: "D" },
    },
    "GET /device": { body: '<input name="_csrf" value="token">' },
    "POST /device/approve": {},
    "POST /oauth/token": { body: { access_token: "secret-access-token" } },
    "GET /v1/owner/connector-install/catalog": { body: { data: [RELEASE] } },
    "POST /v1/owner/connector-install/install-for-add": { status: 201 },
    "POST /_ref/connectors/whatsapp/manual-upload-staged-artifact": {
      status: 202,
      body: {
        status: "validating",
        next_step: { kind: "poll_artifact", url: "/artifact" },
      },
    },
    "GET /artifact": { body: ARTIFACT },
    "POST /_ref/connections/cin_1/run": { status: 202, body: { run_id: "r" } },
    "GET /_ref/connections/cin_1/setup-status": [
      { body: { run: { status: "in_progress", finished_at: null } } },
      { body: { run: { status: "succeeded", finished_at: "now" } } },
    ],
    "GET /v1/streams/messages/records": {
      body: { data: [{ data: { content: MESSAGE } }] },
    },
    ...routes,
  }
  const seen = []
  server = createServer(async (req, res) => {
    let sent = ""
    for await (const chunk of req) sent += chunk
    const route = `${req.method} ${req.url.split("?")[0]}`
    seen.push({ route, sent, headers: req.headers })
    let answer = answers[route] ?? { status: 404 }
    if (Array.isArray(answer))
      answer = answer.length > 1 ? answer.shift() : answer[0]
    if (answer.hang) return
    const headers = answer.cookie ? { "set-cookie": answer.cookie } : {}
    res.writeHead(answer.status ?? 200, headers)
    const body = answer.body ?? ""
    res.end(typeof body === "string" ? body : JSON.stringify(body))
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const lines = []
  let error
  try {
    await check({
      origin: `http://127.0.0.1:${server.address().port}`,
      password: PASSWORD,
      limits: { ...FAST, ...limits },
      log: line => lines.push(line),
    })
  } catch (caught) {
    error = caught
  }
  server.closeAllConnections()
  const output = [...lines, error?.message ?? ""].join("\n")
  assert.ok(!output.includes(PASSWORD), "the password is in the output")
  assert.ok(!output.includes("secret-access-token"), "a token is in the output")
  return { error, lines, seen }
}

const INSTALL = "POST /v1/owner/connector-install/install-for-add"

test("adds the source the way the Add page does and reads its one record", async () => {
  const { error, lines, seen } = await run()
  assert.equal(error, undefined)
  assert.equal(lines.filter(line => line.startsWith("ok: ")).length, 6)
  const install = seen.find(({ route }) => route === INSTALL)
  assert.deepEqual(JSON.parse(install.sent), {
    connector_id: "whatsapp",
    digest: DIGEST,
  })
  assert.equal(install.headers["x-pdpp-csrf"], "token")
  assert.match(install.headers.cookie, /session=1/)
})

test("names the install step and the app's answer, without another try", async () => {
  const { error, seen } = await run({
    [INSTALL]: {
      status: 500,
      body: { error: { code: "api_error", message: "cannot unpack" } },
    },
  })
  assert.ok(error instanceof StepError)
  assert.equal(
    error.message,
    "Could not install the whatsapp connector 1.0.0: the app answered 500 (api_error: cannot unpack)"
  )
  assert.equal(seen.filter(({ route }) => route === INSTALL).length, 1)
})

test("tries again while only the public registry is unreachable", async () => {
  const { error, seen } = await run({
    [INSTALL]: [unreachable, unreachable, { status: 201 }],
  })
  assert.equal(error, undefined)
  assert.equal(seen.filter(({ route }) => route === INSTALL).length, 3)
})

test("fails with the registry as the reason when it stays unreachable", async () => {
  const { error } = await run({ [INSTALL]: unreachable }, { install: 100 })
  assert.match(
    error.message,
    /^Could not install .*not done after 0\.1 s; last: the public connector registry is unreachable/
  )
})

test("an answer that never comes ends at the step's time limit", async () => {
  const { error } = await run({ [INSTALL]: { hang: true } }, { install: 100 })
  assert.match(error.message, /^Could not install .*: not done after 0\.1 s$/)
})

test("a refused password is a failed sign-in", async () => {
  const { error } = await run({
    "POST /owner/login": {
      status: 401,
      body: "<style>p{}</style><p>That password did not work.</p>",
    },
  })
  assert.equal(
    error.message,
    "Could not sign in: the app answered 401 (That password did not work.)"
  )
})

test("reports a file the app refuses and a sync that fails", async () => {
  const refused = await run({
    "GET /artifact": {
      body: {
        status: "failed",
        error: { message: "unsupported" },
        next_step: { kind: "choose_another_file" },
      },
    },
  })
  assert.match(refused.error.message, /^Could not upload .*unsupported/)
  server.close()

  const failed = await run({
    "GET /_ref/connections/cin_1/setup-status": {
      body: {
        run: { status: "failed", finished_at: "now" },
        last_error: { message: "connector stopped" },
      },
    },
  })
  assert.match(failed.error.message, /^Could not sync .*connector stopped/)
})

test("no record, two records or another record is a failure", async () => {
  const good = { data: { content: MESSAGE } }
  for (const data of [[], [good, good], [{ data: { content: "other" } }]]) {
    const { error } = await run({
      "GET /v1/streams/messages/records": { body: { data } },
    })
    assert.match(error.message, /^Could not read the record back: expected/)
    server.close()
  }
})

test("after a restart it finds the one source and its record, and adds nothing", async () => {
  const listed = (...sources) => ({
    "GET /v1/owner/connections": { body: { data: sources } },
  })
  const source = { connection_id: "cin_1", status: "active" }
  const { error, seen } = await run(listed(source), {}, findSourceAfterRestart)
  assert.equal(error, undefined)
  assert.ok(!seen.some(({ route }) => route === INSTALL))
  server.close()

  for (const sources of [
    [],
    [source, source],
    [{ ...source, status: "draft" }],
  ]) {
    const lost = await run(listed(...sources), {}, findSourceAfterRestart)
    assert.match(lost.error.message, /^Could not find the source after/)
    server.close()
  }
  const emptied = await run(
    {
      ...listed(source),
      "GET /v1/streams/messages/records": { body: { data: [] } },
    },
    {},
    findSourceAfterRestart
  )
  assert.match(emptied.error.message, /^Could not read the record back/)
})

test("picks only a release the Add page offers", () => {
  const older = { ...RELEASE, latest: false, version: "0.9.0" }
  assert.equal(pickRelease({ data: [older, RELEASE] }), RELEASE)
  assert.throws(() => pickRelease({ data: [] }), /does not name whatsapp/)
  assert.throws(
    () => pickRelease({ data: [{ ...RELEASE, tier: "development" }] }),
    /does not offer whatsapp/
  )
})

test("describes an empty answer", () => {
  assert.equal(
    describeAnswer({ status: 502, text: "" }),
    "the app answered 502 with no text"
  )
})
