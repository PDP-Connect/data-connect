// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Seed one scene into a running reference server through the real runtime:
 * register the scene's manifest, then run the scene connector with
 * `runConnector`, as `e2e/seed-fixture.mjs` does for the fixture connectors.
 * Prints one JSON line: { scene, connectionId, runId, status, records }.
 * Usage: node --import tsx e2e/scenes/seed-scene.mjs <scene.json>
 */

import { readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { initDb } from "../../reference-implementation/server/db.ts"
import { canonicalConnectorKey } from "../../reference-implementation/server/connector-key.ts"
import {
  admitOwnerRunConnection,
  createSqliteConnectorInstanceStore,
} from "../../reference-implementation/server/stores/connector-instance-store.ts"
import { runConnector } from "../../reference-implementation/runtime/index.ts"

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(dirname(here))
const sceneFile = resolve(process.argv[2] ?? "")
const scene = JSON.parse(await readFile(sceneFile, "utf8"))

const {
  PDPP_AS_URL: asUrl,
  PDPP_RS_URL: rsUrl,
  PDPP_DB_PATH: dbPath,
  PDPP_OWNER_TOKEN: ownerToken,
} = process.env
if (!asUrl || !rsUrl || !dbPath || !ownerToken) {
  throw new Error("Seed requires PDPP_AS_URL, PDPP_RS_URL, PDPP_DB_PATH and PDPP_OWNER_TOKEN")
}

initDb(dbPath)
const manifest = JSON.parse(await readFile(join(repo, scene.manifest), "utf8"))
const registration = await fetch(`${asUrl}/connectors`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(manifest),
})
if (![200, 201, 409].includes(registration.status)) {
  throw new Error(`Connector registration failed (${registration.status}): ${await registration.text()}`)
}

// The runtime filters the child environment, so the scene path is baked into a wrapper.
const wrapper = join(dirname(dbPath), `scene-${scene.id}.mjs`)
await writeFile(
  wrapper,
  `import { replay } from ${JSON.stringify(join(here, "scene-connector.mjs"))}\nawait replay(${JSON.stringify(sceneFile)})\n`
)

const connectorInstanceStore = createSqliteConnectorInstanceStore()
let admitted = null
let runId = null
const result = await runConnector({
  admitRunConnection: async ({ connectorId, connectorInstanceId, ownerSubjectId }) => {
    admitted = await admitOwnerRunConnection({
      connectorId,
      connectorInstanceId,
      connectorInstanceStore,
      ownerSubjectId: ownerSubjectId ?? "owner_local",
    })
    return {
      connectorId: admitted.connectorId,
      connectorInstanceId: admitted.connectorInstanceId,
      ownerSubjectId: admitted.ownerSubjectId,
    }
  },
  collectionMode: "full_refresh",
  connectorId: canonicalConnectorKey(manifest.connector_id) ?? manifest.connector_id,
  connectorPath: wrapper,
  manifest,
  onInteraction: async message => ({
    type: "INTERACTION_RESPONSE",
    request_id: message.request_id,
    status: scene.interactions?.[message.request_id] ?? "success",
    data: {},
  }),
  onStarted: started => {
    runId = started?.run_id ?? started?.runId ?? runId
  },
  ownerToken,
  rsUrl,
  state: null,
})
console.log(
  JSON.stringify({
    scene: scene.id,
    connectionId: admitted?.connectorInstanceId ?? null,
    runId: result.run_id ?? runId,
    status: result.status,
    records: result.records_emitted ?? 0,
    gaps: (result.known_gaps ?? []).map(gap => `${gap.stream}:${gap.reason}`),
  })
)
process.exit(0)
