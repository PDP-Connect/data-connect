// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The reference server as `server/index.ts` starts it, with one change: the
 * controller's connector path resolver points every connector that has a
 * scene queue at the scene connector. Runs then take the product's own path
 * (owner run, schedule, controller, run history) with scripted messages.
 * Queue directory: `<dir of PDPP_DB_PATH>/scene-queue/<connector key>/`.
 * The static-secret prober is replaced too, so no sign-in is sent to a provider.
 * (Only its network transport: the product's own probe runs; world/provider.ts.)
 * The connector registry (ghcr.io) is the world's registry (world/registry.ts): the server's own
 * install service runs, and only its registry calls are answered locally.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { startSceneServer } from "../../reference-implementation/test/helpers/world-seams.ts"
import { verifiedSceneClientTransport } from "./verified-client.ts"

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

/** The scene connector's program for one connector: replay that connector's queue. */
function sceneProgram(key: string): string {
  return `import { replayQueue } from ${JSON.stringify(connector)}\nawait replayQueue(${JSON.stringify(join(queueRoot, key))})\n`
}

function sceneConnectorPath(connectorId: string): string | null {
  const key = canonicalConnectorKey(connectorId) ?? connectorId
  if (!/^[a-z0-9_-]+$/.test(key)) return null
  const queue = join(queueRoot, key)
  mkdirSync(queue, { recursive: true })
  // A scene's `uninstall` step: answer as an uninstalled connector does.
  if (existsSync(join(queue, "uninstalled"))) return null
  const wrapper = join(queueRoot, `${key}.mjs`)
  // The server asks for this path at other times than a start too. A sync that starts just then must not read a half-written
  // program: an empty one ends at once and says nothing.
  const program = sceneProgram(key)
  if (!existsSync(wrapper) || readFileSync(wrapper, "utf8") !== program) {
    writeFileSync(`${wrapper}.new`, program)
    renameSync(`${wrapper}.new`, wrapper)
  }
  return wrapper
}

// The world directory: dials, the call log, the published registry.
const worldDir = process.env.SCENE_WORLD_DIR ?? join(dirname(dbPath), "world")
// Older checkouts (`--code`, calibration) have no world seams: keep the fixture install service there.
const injectedRegistryAvailable = existsSync(join(codeRoot, "reference-implementation/test/helpers/world-seams.ts"))
const legacyWorldSeamsAvailable = existsSync(join(codeRoot, "reference-implementation/server/world-seams.ts"))

// The live prober would contact the provider. Keep the product's own decision
// (which connectors probe at all) and replace only the network call: a probed
// sign-in is accepted and names the account the scene typed.
// The product's own probe now runs too (what a rejection says); the world's `provider` dial
// decides what the provider answers.
const probeHelpers = await loadCredentialProbeHelpers()
const { createWorldProbeTransport } = await import(join(here, "world/provider.ts"))
const sceneProber = createStaticSecretCredentialProber({
  createLiveCredentialProbeTransport: (connectorKey: string) => createWorldProbeTransport(worldDir, connectorKey),
  hasCredentialProbe: probeHelpers.hasCredentialProbe,
  probeCredential: probeHelpers.probeCredential,
})

// A scene with a `catalog` step reads its installed and available versions from this file.
// (Older checkouts only; with world seams the world's registry answers.)
const catalogFile = join(dirname(dbPath), "scene-catalog.json")
const { createSceneInstallService } = await import(join(here, "scene-catalog.ts"))
const { createWorldRegistry } = await import(join(here, "world/registry.ts"))

const options = {
  ...(injectedRegistryAvailable
    ? {}
    : legacyWorldSeamsAvailable
    ? { worldSeams: { connectorRegistry: createWorldRegistry(worldDir, codeRoot, sceneProgram) } }
    : { connectorInstallService: createSceneInstallService(catalogFile, join(codeRoot, "reference-implementation/test/fixtures/shipped-manifests/connectors")) }),
  ...(process.env.PDPP_BIND_HOST ? { bindHost: process.env.PDPP_BIND_HOST } : {}),
  cimdFetchDependencies: verifiedSceneClientTransport,
  connectorPathResolver: sceneConnectorPath,
  staticSecretCredentialProber: sceneProber,
  reachabilityProfile: "server" as const,
}
const server = await (injectedRegistryAvailable
  ? startSceneServer(startServer, options, { connectorRegistry: createWorldRegistry(worldDir, codeRoot, sceneProgram) })
  : startServer(options))
const stop = () => {
  server.asServer?.close()
  server.rsServer?.close()
  process.exit(0)
}
process.on("SIGTERM", stop)
process.on("SIGINT", stop)
