// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Child for reachability-stay-on.test.ts: one server process that turns remote access on and is killed.
// It passes the crash point "opening" when the tunnel process first starts, and "on" once the address is
// proven. The test SIGKILLs it at one of them, so nothing here gets to release or clean up.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { crashPoint } from "../../server/crash-point.ts";
import { RemoteAccessRoute } from "../../server/reachability/remote-access-route.ts";
import { armCrashPoints } from "../helpers/crash-harness.ts";
import { FIXTURE_WAY, stayOnWorld } from "./stay-on-world.ts";

armCrashPoints();

const [home, registryDir, wayFile, owner, portFile] = process.argv.slice(2) as [string, string, string, string, string];

const app = http.createServer((_req, res) => res.end("app"));
await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
const { port } = app.address() as AddressInfo;
writeFileSync(portFile, String(port));

let route: RemoteAccessRoute | null = null;
const world = await stayOnWorld({
  home,
  registryDir,
  transportIn: "controller",
  acknowledge: async (request) => {
    // The library asks this only after the tunnel process has opened the address.
    crashPoint("opening");
    if (!route) throw new Error("not up yet");
    return route.acknowledgeOrigin(request);
  },
});
route = new RemoteAccessRoute(world.library, {
  gate: { currentTarget: async () => `127.0.0.1:${port}`, prepare: async () => undefined },
  owner,
  wayFile,
});
await route.boot();
await route.start({ need: "internet", way: `${FIXTURE_WAY}:session` });

let answered = false;
for (;;) {
  const snapshot = route.snapshot();
  if (snapshot?.status === "on") break;
  if (!answered && snapshot?.status === "needs-you" && snapshot.step?.kind === "approve") {
    answered = true;
    await route.answer({ approve: true, generation: snapshot.step.generation, stepId: snapshot.step.id, stepRevision: snapshot.step.revision });
  }
  // Exception: the child has no test runner to hand it a snapshot stream; its parent bounds the wait.
  await new Promise((resolve) => setTimeout(resolve, 10));
}
crashPoint("on");
