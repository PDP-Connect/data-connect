// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { test } from "node:test"
import { allRedirectsLoopback, knownRedirectHost, loopbackReturnPath } from "../../reference-implementation/lib/app-access.ts"
import { programCopy } from "../../apps/console/src/app/(console)/sources/add/connect-copy.ts"
import { sceneGrantReturnUri, setupFormDestination } from "./fixture-navigation.ts"
import type { Scene } from "./scene-types.ts"
import { browseScenes } from "./scenes/browse.ts"
import { desktopWalkScenes } from "./scenes/desktop-walk.ts"

const practiceConsole = "http://console.invalid:18708"
const destination = (path: string) => setupFormDestination(new URL(path, practiceConsole).href, practiceConsole)

test("the setup form can reach the current sign-in helper, including auto-open", () => {
  assert.deepEqual(destination("/sync-history/run_fixture/stream?auto_open=1"), { kind: "run", id: "run_fixture" })
})

test("the first-sync and legacy per-run routes still return their own kind of id", () => {
  assert.deepEqual(destination("/connect/status/cin_fixture?source=setup"), { kind: "connection", id: "cin_fixture" })
  assert.deepEqual(destination("/syncs/run_fixture"), { kind: "run", id: "run_fixture" })
})

test("an unrelated or foreign page cannot finish the setup form", () => {
  for (const path of [
    "/data-sources/add/fixture",
    "/other/syncs/run_fixture",
    "/sync-history/run_fixture/technical",
    "/sync-history?url=/syncs/run_fixture",
    "/sync-history/run%2Fother/stream",
    "/connect/status/%FF",
    "https://another-console.invalid/sync-history/run_fixture/stream",
  ]) assert.equal(destination(path), null, path)
})

test("whole-app removal uses a web-return fixture without changing ordinary local-return fixtures", () => {
  const local = [sceneGrantReturnUri()]
  assert.equal(allRedirectsLoopback(local), true)
  assert.equal(loopbackReturnPath(local), "/callback")
  const scene: Scene | undefined = browseScenes.find(item => item.id === "app-remove-confirm")
  assert.ok(scene)
  const grant = scene.steps.find(step => "grant" in step)
  assert.ok(grant && "grant" in grant)
  const web = [sceneGrantReturnUri(grant.grant.returnTarget)]
  assert.equal(allRedirectsLoopback(web), false, "not a local sign-in group")
  assert.equal(loopbackReturnPath(web), null)
  assert.equal(knownRedirectHost(web), "scene-app.invalid")
})

test("the same-network setup scene starts with its practice package already installed", () => {
  const scene: Scene | undefined = desktopWalkScenes.find(item => item.id === "desktop-collector-network-setup")
  assert.ok(scene)
  const { publicOrigin, pages, steps } = scene
  const page = pages[0]
  assert.ok(publicOrigin && page)
  const connector = page.path.split("/").at(-1)
  const stage = steps.find(step => "catalog" in step)
  assert.ok(stage && "catalog" in stage, "the scene is not an installation test")
  assert.ok(stage.catalog.some(entry => entry.connector === connector && entry.installed === entry.available))
  assert.equal(page.actions, undefined)
  assert.equal(page.expect, programCopy.enrollmentLifetime(15))
  assert.ok(page.also?.includes(programCopy.sameNetwork))
  assert.ok(page.also?.includes(programCopy.copySetup))
})
