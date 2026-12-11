// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mock, test } from "node:test"

import { DESKTOP_PASSWORD_CHANGE_FAILED, OS_REAUTH_FAILED, PASSWORD_WINDOW_FAILED } from "./password-window-words.ts"

type OwnerPasswordActions = typeof import("./owner-password-actions.ts")
type FirstPasswordActions = typeof import("./owner-password-first-setup-actions.ts")

const PROOF = "desktop-window-proof-0928"

// The value of the local proof cookie on the next request; null sends none.
let cookieValue: string | null = null
// An error the next request writer throws; null lets the real writer run.
let writerFailure: Error | null = null
// The error text the desktop writes into its answer to an OS re-auth request; null writes none.
let reauthError: string | null = null
// How the desktop answers an OS re-auth request.
let reauthStatus = "skipped_linux_polkit_unverified"
// What the owner's sign-ins are, as the console reads them; an Error is a read that fails.
let signIns: Error | { enabled: boolean; sessions: { current: boolean }[]; bearers: unknown[] } = { enabled: true, sessions: [{ current: true }], bearers: [] }

let loaded: Promise<{
  owner: OwnerPasswordActions
  remote: FirstPasswordActions
}> | null = null

// The real actions and the real proof check in owner-credential-client.ts.
// Only the request cookie, the session check and the desktop's answer to an
// OS re-auth request are faked. The RI's request writers are real, so a
// test counts the request files they write.
function loadActions() {
  loaded ??= (async () => {
    mock.module("server-only", { namedExports: {} })
    mock.module(new URL("./owner-sessions-data.ts", import.meta.url).href, {
      namedExports: {
        loadOwnerSessionInventory: async () => {
          if (signIns instanceof Error) throw signIns
          return signIns
        },
      },
    })
    mock.module("next/cache", {
      namedExports: { revalidatePath: () => {} },
    })
    mock.module("next/headers", {
      namedExports: {
        cookies: async () => ({
          get: (name: string) =>
            cookieValue === null ? undefined : { name, value: cookieValue },
        }),
      },
    })
    mock.module(new URL("../lib/dashboard-access.ts", import.meta.url).href, {
      namedExports: { requireDashboardAccess: async () => {} },
    })
    mock.module(new URL("../lib/verify-session.ts", import.meta.url).href, {
      namedExports: { verifyDashboardSession: async () => {} },
    })
    mock.module(new URL("../lib/login-redirect.ts", import.meta.url).href, {
      namedExports: { redirectToOwnerLogin: async () => {} },
    })
    mock.module(new URL("../lib/owner-token.ts", import.meta.url).href, {
      namedExports: {
        referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
        getAsInternalUrl: () => "http://127.0.0.1:1",
        getOwnerToken: async () => "unused",
        getRsInternalUrl: () => "http://127.0.0.1:1",
        ReferenceServerUnreachableError: Error,
        ResourceServerHttpError: Error,
        withOwnerSessionCookie: async (init: RequestInit = {}) => init,
      },
    })
    const ownerSet =
      await import("pdpp-reference-implementation/owner-password-owner-set")
    mock.module("pdpp-reference-implementation/owner-password-owner-set", {
      namedExports: {
        ...ownerSet,
        requestOwnerPasswordWindow: async (
          ...args: Parameters<typeof ownerSet.requestOwnerPasswordWindow>
        ) => {
          if (writerFailure) throw writerFailure
          return ownerSet.requestOwnerPasswordWindow(...args)
        },
        readOwnerOsReauthRequest: async (
          _dataDir: string,
          requestId: number
        ) => ({
          completedRequestId: requestId,
          ...(reauthError === null ? {} : { error: reauthError }),
          grantId: "grant-0928",
          requestId,
          status: reauthStatus,
        }),
      },
    })
    return {
      owner: await import("./owner-password-actions.ts"),
      remote: await import("./owner-password-first-setup-actions.ts"),
    }
  })()
  return loaded
}

interface Desktop {
  platform: NodeJS.Platform
  proof: string | undefined
  cookie: string | null
}

// Runs `run` as the desktop console on `platform`, with the desktop-given
// proof and the request's cookie, in a fresh data directory. Returns the
// result and the request files written.
async function onDesktop<T>(
  desktop: Desktop,
  run: () => Promise<T>
): Promise<{ result: T; files: string[] }> {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")
  const names = [
    "PDPP_DATA_DIR",
    "PDPP_MANAGED_DESKTOP_HOST",
    "PDPP_OWNER_CREDENTIAL_REVEAL_PROOF",
    "PDPP_OWNER_PASSWORD_SOURCE",
  ] as const
  const saved = new Map(names.map(name => [name, process.env[name]]))
  const dataDir = await mkdtemp(join(tmpdir(), "owner-password-actions-"))
  Object.defineProperty(process, "platform", { value: desktop.platform })
  process.env.PDPP_DATA_DIR = dataDir
  process.env.PDPP_MANAGED_DESKTOP_HOST = "1"
  process.env.PDPP_OWNER_PASSWORD_SOURCE = "desktop_generated"
  if (desktop.proof === undefined)
    delete process.env.PDPP_OWNER_CREDENTIAL_REVEAL_PROOF
  else process.env.PDPP_OWNER_CREDENTIAL_REVEAL_PROOF = desktop.proof
  cookieValue = desktop.cookie
  reauthStatus =
    desktop.platform === "linux" ? "skipped_linux_polkit_unverified" : "authenticated"
  try {
    const result = await run()
    const files = (await readdir(dataDir)).filter(
      name => name.startsWith("owner-") && !name.endsWith(".lock")
    )
    return { files: files.sort(), result }
  } finally {
    if (platform) Object.defineProperty(process, "platform", platform)
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(dataDir, { force: true, recursive: true })
  }
}

const REFUSED = /from the local desktop app/

for (const platform of ["linux", "darwin", "win32"] as const) {
  test(`${platform}: a password change from the desktop's own webview opens the window`, async () => {
    const { owner } = await loadActions()
    const { files, result } = await onDesktop(
      { cookie: PROOF, platform, proof: PROOF },
      () => owner.requestDesktopOwnerPasswordChangeAction()
    )
    assert.deepEqual(result, {
      linuxPolkitUnverified: platform === "linux",
      ok: true,
    })
    assert.ok(
      files.some(name => name.startsWith("owner-os-reauth-request-")),
      `${files}`
    )
    assert.ok(
      files.some(name => name.startsWith("owner-password-window-request-")),
      `${files}`
    )
  })

  for (const [label, desktop] of [
    ["a forged proof cookie", { cookie: "forged-by-remote-browser", proof: PROOF }],
    ["no proof cookie (a remote browser)", { cookie: null, proof: PROOF }],
    ["a proof of a different length", { cookie: `${PROOF}x`, proof: PROOF }],
    ["an empty desktop proof", { cookie: "", proof: "" }],
    ["no desktop proof", { cookie: PROOF, proof: undefined }],
  ] as const) {
    test(`${platform}: ${label} is refused before the OS prompt or window is requested`, async () => {
      const { owner } = await loadActions()
      const { files, result } = await onDesktop({ ...desktop, platform }, () =>
        owner.requestDesktopOwnerPasswordChangeAction()
      )
      assert.equal(result.ok, false)
      assert.match(result.message ?? "", REFUSED)
      assert.deepEqual(files, [])
    })
  }
}

test("the first-password window needs the verified local proof", async () => {
  const { remote } = await loadActions()
  for (const cookie of ["forged-by-remote-browser", null]) {
    const window = await onDesktop(
      { cookie, platform: "darwin", proof: PROOF },
      () => remote.requestOwnerPasswordWindowAction()
    )
    assert.equal(window.result.ok, false)
    assert.deepEqual(window.files, [])
  }

  const window = await onDesktop(
    { cookie: PROOF, platform: "darwin", proof: PROOF },
    () => remote.requestOwnerPasswordWindowAction()
  )
  assert.deepEqual(window.result, { ok: true })
  assert.ok(
    window.files.some(name => name.startsWith("owner-password-window-request-")),
    `${window.files}`
  )
})

const requestFile = (dir: string) => readFile(join(dir, "owner-password-window-request.json"), "utf8").then(JSON.parse)

// A first password never carries the sentence about signing others out: the console reads nothing about other
// sign-ins and says nothing about them, whoever else is signed in.
for (const [label, inventory] of [
  ["only this screen signed in", { enabled: true, sessions: [{ current: true }], bearers: [] }],
  ["another browser signed in", { enabled: true, sessions: [{ current: true }, { current: false }], bearers: [] }],
  ["a command-line token signed in", { enabled: true, sessions: [{ current: true }], bearers: [{ id: "token" }] }],
  ["sign-ins that cannot be read", new Error("the server did not answer")],
] as const) {
  test(`the first-password window is asked for without any word on other sign-ins when ${label}`, async () => {
    const { remote } = await loadActions()
    signIns = inventory as typeof signIns
    try {
      const request = await onDesktop({ cookie: PROOF, platform: "darwin", proof: PROOF }, async () => {
        const result = await remote.requestOwnerPasswordWindowAction()
        return { result, written: await requestFile(process.env.PDPP_DATA_DIR!) }
      })
      assert.deepEqual(request.result.result, { ok: true })
      assert.deepEqual(request.result.written, { purpose: "initial_setup", requestId: 1 })
    } finally {
      signIns = { enabled: true, sessions: [{ current: true }], bearers: [] }
    }
  })
}

// A password change is told whether another browser or token is signed in, so its window says that choosing a
// password signs them out only then ("unknown" is said, as it may be true).
for (const [label, inventory, told] of [
  ["only this screen signed in", { enabled: true, sessions: [{ current: true }], bearers: [] }, "no"],
  ["sign-in off", { enabled: false, sessions: [], bearers: [] }, "no"],
  ["another browser signed in", { enabled: true, sessions: [{ current: true }, { current: false }], bearers: [] }, "yes"],
  ["a command-line token signed in", { enabled: true, sessions: [{ current: true }], bearers: [{ id: "token" }] }, "yes"],
  ["sign-ins that cannot be read", new Error("the server did not answer"), "unknown"],
] as const) {
  test(`the change-password window is asked for with "${told}" when ${label}`, async () => {
    const { owner } = await loadActions()
    signIns = inventory as typeof signIns
    try {
      const request = await onDesktop({ cookie: PROOF, platform: "darwin", proof: PROOF }, async () => {
        const result = await owner.requestDesktopOwnerPasswordChangeAction()
        return { result, written: await requestFile(process.env.PDPP_DATA_DIR!) }
      })
      assert.equal(request.result.result.ok, true)
      assert.equal(request.result.written.purpose, "change")
      assert.equal(request.result.written.otherSignIns, told)
    } finally {
      signIns = { enabled: true, sessions: [{ current: true }], bearers: [] }
    }
  })
}

// A failed request writer throws an error with a file path and an operating-system code in it. The page must get
// words for the person; the error goes to the server log.
const INTERNAL = "EACCES: permission denied, open '/home/someone/.pdpp/owner-password-window-request-7.json'"

for (const [label, run, words] of [
  [
    "the first-password window",
    (actions: Awaited<ReturnType<typeof loadActions>>) => actions.remote.requestOwnerPasswordWindowAction(),
    PASSWORD_WINDOW_FAILED,
  ],
  [
    "a desktop password change",
    (actions: Awaited<ReturnType<typeof loadActions>>) => actions.owner.requestDesktopOwnerPasswordChangeAction(),
    DESKTOP_PASSWORD_CHANGE_FAILED,
  ],
] as const) {
  test(`${label} that cannot be requested shows words, and the error goes to the log`, async () => {
    const actions = await loadActions()
    const logged = mock.method(console, "error", (() => {}) as (...args: unknown[]) => void)
    writerFailure = new Error(INTERNAL)
    try {
      const { result } = await onDesktop(
        { cookie: PROOF, platform: "darwin", proof: PROOF },
        () => run(actions)
      )
      assert.deepEqual(result, { message: words, ok: false })
      assert.equal(logged.mock.callCount(), 1)
      assert.ok(logged.mock.calls[0]?.arguments.includes(writerFailure))
    } finally {
      writerFailure = null
      logged.mock.restore()
    }
  })
}

test("an error the desktop reports from the OS prompt shows words, and the text goes to the log", async () => {
  const { owner } = await loadActions()
  const logged = mock.method(console, "error", (() => {}) as (...args: unknown[]) => void)
  reauthError = "OS re-auth failed: Os { code: 13, kind: PermissionDenied, message: \"/home/someone/.pdpp\" }"
  try {
    const { files, result } = await onDesktop(
      { cookie: PROOF, platform: "darwin", proof: PROOF },
      () => owner.requestDesktopOwnerPasswordChangeAction()
    )
    assert.deepEqual(result, { message: OS_REAUTH_FAILED, ok: false })
    assert.equal(logged.mock.callCount(), 1)
    assert.ok(logged.mock.calls[0]?.arguments.includes(reauthError))
    assert.ok(!files.some(name => name.startsWith("owner-password-window-request-")), `${files}`)
  } finally {
    reauthError = null
    logged.mock.restore()
  }
})
