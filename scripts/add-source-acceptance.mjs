#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Add one data source to a freshly installed, running DataConnect, and read
// one record back. It makes the calls the Add page makes, at the app's own
// address: sign in, read the signed list of connectors, install one, upload a
// made-up export file, sync, read. A person's first use depends on all of it.
//
// The source must take a file (no account, no browser), and must be one the
// Add page offers: a "supported" or "preview" release. iCal is a "development"
// release today, so the server refuses to add it. WhatsApp takes a text file.
//
// With --after-restart it adds nothing: it signs in to the app that was ended
// and started again, and expects the one source and its record to be there.
//
// Usage: DATACONNECT_OWNER_PASSWORD=<the password the app was started with>
//   node scripts/add-source-acceptance.mjs --app-data-dir <dir> [--after-restart]

import { parseArgs } from "node:util"
import { readConsolePort } from "./clean-install-acceptance.mjs"
import { isMainModule } from "./is-main-module.js"

export const CONNECTOR = "whatsapp"
const STREAM = "messages"
const MESSAGE = "Made-up message for the release check"
// The 25th cannot be a month, so the connector can tell day from month.
const EXPORT_FILE = {
  name: "WhatsApp Chat with Release Check.txt",
  text: `25/03/2026, 09:15 - Release Check: ${MESSAGE}\n`,
}

const SECOND = 1000
export const DEFAULT_LIMITS = {
  signIn: 60 * SECOND,
  // Both can wait for the public registry; an install also downloads.
  list: 180 * SECOND,
  install: 270 * SECOND,
  upload: 60 * SECOND,
  sync: 180 * SECOND,
  read: 60 * SECOND,
  poll: 1 * SECOND,
  registryRetry: 20 * SECOND,
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export class StepError extends Error {
  constructor(step, reason) {
    super(`Could not ${step}: ${reason}`)
    this.name = "StepError"
  }
}

// The server's answer as one line a person can read.
export function describeAnswer({ status, text, json }) {
  const error = json?.error
  const detail =
    typeof error === "object" && error !== null
      ? [error.code, error.message].filter(Boolean).join(": ")
      : text.replace(/<(style|script)\b[\s\S]*?<\/\1>|<[^>]*>/g, " ")
  const line = detail.replace(/\s+/g, " ").trim().slice(0, 600)
  return `the app answered ${status}${line ? ` (${line})` : " with no text"}`
}

function isRegistryUnreachable(answer) {
  return (
    answer.status === 503 && answer.json?.error?.code === "registry_unreachable"
  )
}

export function pickRelease(catalog, connector = CONNECTOR) {
  const releases = (catalog?.data ?? []).filter(
    row => row.connector_key === connector
  )
  const offered = releases.find(
    row => row.latest && ["supported", "preview"].includes(row.tier)
  )
  if (offered) return offered
  throw new Error(
    releases.length === 0
      ? `the list of connectors does not name ${connector}`
      : `the Add page does not offer ${connector}: its latest release is not "supported" or "preview"`
  )
}

function createClient(origin) {
  const cookies = new Map()
  async function request(
    method,
    path,
    { signal, form, body, raw, headers, token } = {}
  ) {
    const sent = { accept: "application/json", origin, ...headers }
    let payload = raw
    if (form) payload = new URLSearchParams(form)
    if (body) {
      payload = JSON.stringify(body)
      sent["content-type"] = "application/json"
    }
    if (token) sent.authorization = `Bearer ${token}`
    else sent.cookie = [...cookies].map(pair => pair.join("=")).join("; ")
    const response = await fetch(new URL(path, origin), {
      method,
      headers: sent,
      body: payload,
      redirect: "manual",
      signal,
    })
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";", 1)[0]
      const at = pair.indexOf("=")
      cookies.set(pair.slice(0, at), pair.slice(at + 1))
    }
    const text = await response.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      // Pages and empty answers are not JSON.
    }
    return { status: response.status, headers: response.headers, text, json }
  }
  return { request, cookie: name => cookies.get(name) }
}

const formToken = page =>
  /name="_csrf" value="([^"]+)"/.exec(page.text)?.[1] ?? ""

function expectStatus(answer, ...statuses) {
  if (!statuses.includes(answer.status)) throw new Error(describeAnswer(answer))
  return answer
}

async function signIn({
  origin,
  password,
  limits: given = {},
  log = console.log,
}) {
  const limits = { ...DEFAULT_LIMITS, ...given }
  const { request, cookie } = createClient(origin)

  async function step(name, limit, run) {
    const started = Date.now()
    const signal = AbortSignal.timeout(limit)
    // What the step last saw, so that a time limit says more than "too late".
    const progress = { last: "" }
    try {
      const result = await run(signal, progress)
      log(`ok: ${name} (${((Date.now() - started) / SECOND).toFixed(1)} s)`)
      return result
    } catch (error) {
      if (signal.aborted) {
        const last = progress.last ? `; last: ${progress.last}` : ""
        throw new StepError(name, `not done after ${limit / SECOND} s${last}`)
      }
      const cause = error.cause?.message ?? error.cause?.code
      throw new StepError(
        name,
        error.message === "fetch failed"
          ? `the app did not answer (${cause ?? "no reason given"})`
          : error.message
      )
    }
  }

  const token = await step("sign in", limits.signIn, async signal => {
    const page = expectStatus(
      await request("GET", "/owner/login?method=password", {
        signal,
        headers: { accept: "text/html" },
      }),
      200
    )
    const signedIn = await request("POST", "/owner/login", {
      signal,
      form: { password, _csrf: formToken(page), return_to: "/device" },
    })
    // A refused password shows the sign-in page again, with status 200 or 401.
    expectStatus(signedIn, 302, 303)

    // Reading records needs an access token. Get one as an outside tool does.
    const client = expectStatus(
      await request("POST", "/oauth/register", {
        signal,
        body: {
          client_name: "Release check",
          redirect_uris: ["http://127.0.0.1/unused"],
          token_endpoint_auth_method: "none",
        },
      }),
      200,
      201
    ).json
    const device = expectStatus(
      await request("POST", "/oauth/device_authorization", {
        signal,
        form: { client_id: client.client_id },
      }),
      200
    ).json
    const approval = await request(
      "GET",
      `/device?user_code=${encodeURIComponent(device.user_code)}`,
      { signal, headers: { accept: "text/html" } }
    )
    expectStatus(
      await request("POST", "/device/approve", {
        signal,
        form: { user_code: device.user_code, _csrf: formToken(approval) },
      }),
      200,
      302,
      303
    )
    return expectStatus(
      await request("POST", "/oauth/token", {
        signal,
        form: {
          client_id: client.client_id,
          device_code: device.device_code,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        },
      }),
      200
    ).json.access_token
  })

  return { cookie, limits, log, request, step, token }
}

async function readTheOneRecord({ limits, request, step, token }, connection) {
  return step("read the record back", limits.read, async signal => {
    const query = new URLSearchParams({
      limit: "10",
      connector_id: CONNECTOR,
      connector_instance_id: connection,
    })
    const records =
      expectStatus(
        await request("GET", `/v1/streams/${STREAM}/records?${query}`, {
          signal,
          token,
        }),
        200
      ).json?.data ?? []
    if (records.length !== 1 || records[0].data?.content !== MESSAGE) {
      throw new Error(
        `expected exactly the one made-up message, got ${records.length} records: ${JSON.stringify(records).slice(0, 600)}`
      )
    }
    return records[0]
  })
}

export async function findSourceAfterRestart(app) {
  const session = await signIn(app)
  const { limits, request, step, token } = session
  const connection = await step(
    "find the source after the restart",
    limits.read,
    async signal => {
      const sources =
        expectStatus(
          await request("GET", "/v1/owner/connections", { signal, token }),
          200
        ).json?.data ?? []
      const [source] = sources
      if (sources.length !== 1 || source.status !== "active") {
        throw new Error(
          `expected exactly the one added source, got ${sources.length}: ${JSON.stringify(sources.map(({ connector_id, status }) => ({ connector_id, status })))}`
        )
      }
      return source.connection_id
    }
  )
  return readTheOneRecord(session, connection)
}

export async function addSourceAndReadRecord(app) {
  const session = await signIn(app)
  const { cookie, limits, log, request, step, token } = session

  // Only an unreachable public registry is worth another try. Every other
  // refusal is an answer about the app, and is reported at once.
  async function untilRegistryAnswers(signal, progress, ask) {
    for (;;) {
      const answer = await ask()
      if (!isRegistryUnreachable(answer)) return answer
      progress.last = `the public connector registry is unreachable; ${describeAnswer(answer)}`
      log(`waiting: ${progress.last}`)
      await sleep(limits.registryRetry)
      signal.throwIfAborted()
    }
  }

  const release = await step(
    "read the list of connectors",
    limits.list,
    async (signal, progress) => {
      const answer = await untilRegistryAnswers(signal, progress, () =>
        request("GET", "/v1/owner/connector-install/catalog", { signal, token })
      )
      return pickRelease(expectStatus(answer, 200).json)
    }
  )

  await step(
    `install the ${CONNECTOR} connector ${release.version}`,
    limits.install,
    async (signal, progress) => {
      const answer = await untilRegistryAnswers(signal, progress, () =>
        request("POST", "/v1/owner/connector-install/install-for-add", {
          signal,
          headers: { "x-pdpp-csrf": cookie("pdpp_owner_csrf") ?? "" },
          body: { connector_id: CONNECTOR, digest: release.digest },
        })
      )
      expectStatus(answer, 201)
    }
  )

  const upload = await step(
    "upload the made-up file",
    limits.upload,
    async (signal, progress) => {
      let { json: artifact } = expectStatus(
        await request(
          "POST",
          `/_ref/connectors/${CONNECTOR}/manual-upload-staged-artifact?file_name=${encodeURIComponent(EXPORT_FILE.name)}`,
          {
            signal,
            headers: { "content-type": "application/vnd.pdpp.manual-upload" },
            raw: EXPORT_FILE.text,
          }
        ),
        202
      )
      while (artifact.next_step?.kind === "poll_artifact") {
        progress.last = `the file is "${artifact.status}"`
        await sleep(limits.poll)
        artifact = expectStatus(
          await request("GET", artifact.next_step.url, { signal }),
          200
        ).json
      }
      if (artifact.next_step?.kind !== "run_connection") {
        throw new Error(
          `the app did not accept the file: ${JSON.stringify(artifact.error ?? artifact.status)}`
        )
      }
      return artifact
    }
  )

  await step("sync the source", limits.sync, async (signal, progress) => {
    const { url, method, body } = upload.next_step
    const started = expectStatus(
      await request(method, url, { signal, body }),
      200,
      201,
      202
    ).json
    const statusUrl = `/_ref/connections/${encodeURIComponent(upload.connection_id)}/setup-status?run_id=${encodeURIComponent(started.run_id)}`
    for (;;) {
      const status = expectStatus(
        await request("GET", statusUrl, { signal }),
        200
      ).json
      const state = status.run?.status ?? status.setup_state
      progress.last = `the sync is "${state}"`
      if (state === "succeeded") return
      if (status.run?.finished_at) {
        throw new Error(
          `the sync ended as "${state}"${status.last_error ? `: ${JSON.stringify(status.last_error)}` : ""}`
        )
      }
      await sleep(limits.poll)
    }
  })

  return readTheOneRecord(session, upload.connection_id)
}

async function main() {
  const { values } = parseArgs({
    options: {
      "app-data-dir": { type: "string" },
      "after-restart": { type: "boolean", default: false },
    },
  })
  const password = process.env.DATACONNECT_OWNER_PASSWORD
  if (!values["app-data-dir"] || !password) {
    throw new Error(
      "--app-data-dir and the environment variable DATACONNECT_OWNER_PASSWORD are required"
    )
  }
  const port = readConsolePort(values["app-data-dir"])
  if (port === null)
    throw new Error("The app has not written its port: it is not serving")
  const app = { origin: `http://127.0.0.1:${port}`, password }
  if (values["after-restart"]) {
    await findSourceAfterRestart(app)
    console.log("The source and its record are still there: passed")
  } else {
    await addSourceAndReadRecord(app)
    console.log("One source added and its record read: passed")
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch(error => {
    console.log(`::error::${error.message}`)
    process.exit(1)
  })
}
