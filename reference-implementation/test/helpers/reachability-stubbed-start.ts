// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { join } from "node:path"
import type { TestContext } from "node:test"
import { RemoteAccessRoute } from "../../server/reachability/remote-access-route.ts"
import { folderInUse } from "./folder-in-use.ts"
import { onAt, scriptedRouteLibrary } from "./scripted-route-library.ts"

// One Turn on of a route whose proof the test releases, with the desktop host's shape: the listener it
// serves is read live. Until `answer()` the route is starting; after it, the route is on at `origin`.
export async function stubbedStart(t: TestContext, input: { origin: string }) {
  const listener = "127.0.0.1:18765"
  const scripted = scriptedRouteLibrary()
  const folder = folderInUse(t, "reachability-stubbed-start-")
  const service = new RemoteAccessRoute(scripted.library, {
    gate: { currentTarget: async () => listener, prepare: async () => undefined },
    owner: "fixture-owner",
    wayFile: join(folder.root, "way.json"),
  })
  // It saves a new address in the background, so it ends before its folder goes.
  folder.closeFirst(() => service.release(0))
  await service.boot()
  await service.start({ need: "internet", way: "fixture-way:session" })
  return {
    answer: () => scripted.last()!.set(onAt(input.origin)),
    origin: new URL(input.origin).origin,
    service,
  }
}
