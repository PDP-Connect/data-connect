// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The reference server as `server/index.ts` starts it, with one change: the
 * controller's connector path resolver points every connector that has a
 * scene queue at the scene connector. Runs then take the product's own path
 * (owner run, schedule, controller, run history) with scripted messages.
 * Queue directory: `<dir of PDPP_DB_PATH>/scene-queue/<connector key>/`.
 * The static-secret prober is replaced too, so no sign-in is sent to a provider.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// SCENE_CODE_ROOT runs another checkout's server (calibration on old code).
const here = dirname(fileURLToPath(import.meta.url))
const codeRoot = process.env.SCENE_CODE_ROOT ?? dirname(dirname(here))
const server_ = (path: string) => import(join(codeRoot, "reference-implementation/server", path))
const { canonicalConnectorKey } = await server_("connector-key.ts")
const { startServer } = await server_("index.ts")
const { loadCredentialProbeHelpers } = await server_("polyfill-connectors-runtime.ts")
const { createStaticSecretCredentialProber } = await server_("stores/static-secret-credential-probe.ts")

const dbPath = process.env.PDPP_DB_PATH
if (!dbPath) throw new Error("PDPP_DB_PATH is required")
const queueRoot = join(dirname(dbPath), "scene-queue")
const connector = join(here, "scene-connector.mjs")

function sceneConnectorPath(connectorId: string): string | null {
  const key = canonicalConnectorKey(connectorId) ?? connectorId
  if (!/^[a-z0-9_-]+$/.test(key)) return null
  const queue = join(queueRoot, key)
  mkdirSync(queue, { recursive: true })
  // A scene's `uninstall` step: answer as an uninstalled connector does.
  if (existsSync(join(queue, "uninstalled"))) return null
  const wrapper = join(queueRoot, `${key}.mjs`)
  writeFileSync(wrapper, `import { replayQueue } from ${JSON.stringify(connector)}\nawait replayQueue(${JSON.stringify(queue)})\n`)
  return wrapper
}

// The live prober would contact the provider. Keep the product's own decision
// (which connectors probe at all) and replace only the network call: a probed
// sign-in is accepted and names the account the scene typed.
const probeHelpers = await loadCredentialProbeHelpers()
const sceneProber = createStaticSecretCredentialProber({
  createLiveCredentialProbeTransport: () => ({}),
  hasCredentialProbe: probeHelpers.hasCredentialProbe,
  probeCredential: ({ secret }: { secret: string }) => {
    let typed: Record<string, unknown> = {}
    try {
      typed = JSON.parse(secret)
    } catch {
      // A single-value secret (an API key) names no account.
    }
    const identity = [typed.username, typed.account_email, typed.email].find(value => typeof value === "string")
    return Promise.resolve({ detail: null, identity: (identity as string | undefined) ?? "scene account" })
  },
})

// A scene with a `catalog` step reads its installed and available versions from this file.
const catalogFile = join(dirname(dbPath), "scene-catalog.json")
const { createSceneInstallService } = await import(join(here, "scene-catalog.ts"))

const server = await startServer({
  connectorInstallService: createSceneInstallService(catalogFile, join(codeRoot, "reference-implementation/test/fixtures/shipped-manifests/connectors")),
  ...(process.env.PDPP_BIND_HOST ? { bindHost: process.env.PDPP_BIND_HOST } : {}),
  connectorPathResolver: sceneConnectorPath,
  staticSecretCredentialProber: sceneProber,
  reachabilityProfile: "server",
})
const stop = () => {
  server.asServer?.close()
  server.rsServer?.close()
  process.exit(0)
}
process.on("SIGTERM", stop)
process.on("SIGINT", stop)
