// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { RemoteAccessRoute } from "../../server/reachability/remote-access-route.ts"
import { onAt, scriptedRouteLibrary } from "./scripted-route-library.ts"

// One Turn on of a route whose proof the test releases, with the desktop host's shape: the listener it
// serves is read live. Until `answer()` the route is starting; after it, the route is on at `origin`.
export async function stubbedStart(t: TestContext, input: { origin: string }) {
  const listener = "127.0.0.1:18765"
  const scripted = scriptedRouteLibrary()
  const root = mkdtempSync(join(tmpdir(), "reachability-stubbed-start-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const service = new RemoteAccessRoute(scripted.library, {
    gate: { currentTarget: async () => listener, prepare: async () => undefined },
    owner: "fixture-owner",
    wayFile: join(root, "way.json"),
  })
  await service.boot()
  await service.start({ need: "internet", way: "fixture-way:session" })
  return {
    answer: () => scripted.last()!.set(onAt(input.origin)),
    origin: new URL(input.origin).origin,
    service,
  }
}
