// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { afterEach, mock, test } from "node:test"

type RecoveryKeyClient = typeof import("./recovery-key-client.ts")

const REFUSAL = "Could not obtain a CSRF token for recovery kit export."

// The owner session cookie and the CSRF cookie on the incoming request.
let sessionCookie: string | null = null
let csrfCookie: string | undefined

let loaded: Promise<RecoveryKeyClient> | null = null

function loadClient(): Promise<RecoveryKeyClient> {
  loaded ??= (async () => {
    mock.module("next/headers", {
      namedExports: {
        cookies: async () => ({
          get: (name: string) =>
            csrfCookie === undefined || name !== "pdpp_owner_csrf"
              ? undefined
              : { name, value: csrfCookie },
        }),
      },
    })
    mock.module(new URL("./verify-session.ts", import.meta.url).href, {
      namedExports: { verifyDashboardSession: async () => {} },
    })
    mock.module(new URL("./owner-token.ts", import.meta.url).href, {
      namedExports: {
        referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
        getAsInternalUrl: () => "http://127.0.0.1:1",
        getOwnerSessionCookieHeader: async () => sessionCookie,
        getRsInternalUrl: () => "http://127.0.0.1:2",
        ReferenceServerUnreachableError: Error,
        ResourceServerHttpError: Error,
      },
    })
    return import("./recovery-key-client.ts")
  })()
  return loaded
}

const realFetch = globalThis.fetch
let requests: { url: string; init: RequestInit }[] = []

function stubFetch(handler: (url: string) => Response) {
  requests = []
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input)
    requests.push({ url, init })
    return handler(url)
  }) as typeof fetch
}

afterEach(() => {
  globalThis.fetch = realFetch
  sessionCookie = null
  csrfCookie = undefined
})

test("refuses locally when CSRF is present but there is no owner session", async () => {
  const { exportRecoveryKitCode } = await loadClient()
  csrfCookie = "csrf-value"
  sessionCookie = null
  stubFetch(() => new Response("unexpected", { status: 500 }))

  await assert.rejects(exportRecoveryKitCode("typed-password"), { message: REFUSAL })
  assert.equal(requests.length, 0, "no request may carry the typed password without a session")
})

test("sends the export with the owner session and CSRF when both are present", async () => {
  const { exportRecoveryKitCode } = await loadClient()
  csrfCookie = "csrf-value"
  sessionCookie = "pdpp_owner_session=abc"
  stubFetch(() => Response.json({ data: { code: "RECOVERY-CODE" } }))

  assert.equal(await exportRecoveryKitCode("typed-password"), "RECOVERY-CODE")
  assert.equal(requests.length, 1)
  assert.match(requests[0]?.url ?? "", /\/v1\/owner\/recovery-kit\/export$/)
})

test("sends the password once in the JSON body, beside the session and CSRF pair", async () => {
  const { exportRecoveryKitCode } = await loadClient()
  csrfCookie = "csrf-value"
  sessionCookie = "pdpp_owner_session=abc"
  stubFetch(() => Response.json({ data: { code: "0200-0000-036B-6579-E5EA" }, object: "recovery_kit_export" }))

  assert.equal(await exportRecoveryKitCode("hunter2-hunter2-hunter2"), "0200-0000-036B-6579-E5EA")
  const sent = requests[0]?.init
  assert.equal(sent?.method, "POST")
  assert.deepEqual(JSON.parse(String(sent?.body)), { password: "hunter2-hunter2-hunter2", _csrf: "csrf-value" })
  const headers = sent?.headers as Record<string, string>
  assert.equal(headers["Content-Type"], "application/json")
  assert.match(headers.Cookie ?? "", /pdpp_owner_session=abc/)
})

test("a refusal carries the server's stable error code and never echoes the password", async () => {
  const { exportRecoveryKitCode, RecoveryKitExportRefusedError } = await loadClient()
  csrfCookie = "csrf-value"
  sessionCookie = "pdpp_owner_session=abc"
  stubFetch(() => Response.json({ error: { code: "owner_password_invalid", message: "That password is not right." } }, { status: 401 }))

  await assert.rejects(exportRecoveryKitCode("secret-secret-secret"), (err: unknown) => {
    assert.ok(err instanceof RecoveryKitExportRefusedError)
    assert.equal(err.code, "owner_password_invalid")
    assert.equal(err.status, 401)
    assert.doesNotMatch(`${err.message}${JSON.stringify(err)}`, /secret-secret-secret/)
    return true
  })
})
