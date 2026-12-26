// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// An address that stays the same, for an assistant on the internet, against the relay library's own list and steps on
// a computer where Tailscale is a stand-in (fixtures/reachability/tailscale-computer.ts).
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import type { RouteSnapshot, RouteStep } from "@tnunamak/gozar";
import { RemoteAccessRoute } from "../server/reachability/remote-access-route.ts";
import { stayOnStatus } from "../server/reachability/stay-on.ts";
import { LASTING_ADDRESS, tailscaleComputer, type TailscaleState } from "./fixtures/reachability/tailscale-computer.ts";
import { folderInUse } from "./helpers/folder-in-use.ts";
import { untrustedStatePathReason } from "./helpers/trusted-state-path.ts";

// The library refuses every state path inside the repo's test sandbox (see the helper); there these tests say why they
// cannot run. Run them directly: node --import tsx --test test/reachability-lasting-address.test.ts
const untrusted = untrustedStatePathReason(tmpdir());
const realLibrary = { skip: untrusted ? `the library refuses every state path here: ${untrusted}` : false, timeout: 60_000 };

async function computer(t: TestContext, state: TailscaleState, allowed = false) {
  const { closeFirst, root } = folderInUse(t, "lasting-address-");
  let route: RemoteAccessRoute | null = null;
  const world = await tailscaleComputer({ acknowledge: (request) => route!.acknowledgeOrigin(request), allowed, home: join(root, "home"), state });
  /** One run of DataConnect on this computer; after a release, the next run. */
  const run = async () => {
    const service = new RemoteAccessRoute(world.library, {
      gate: { currentTarget: async () => world.target, prepare: async () => undefined },
      owner: "dataconnect-owner",
      wayFile: join(root, "state", "remote-access-way.json"),
    });
    route = service;
    await service.boot();
    return service;
  };
  closeFirst(async () => {
    await route?.stop().catch(() => undefined);
    await route?.release(3000).catch(() => undefined);
    await world.close();
  });
  return { daemon: world.daemon, run, service: await run() };
}

async function until(service: RemoteAccessRoute, what: string, check: (snapshot: RouteSnapshot) => boolean): Promise<RouteSnapshot> {
  const end = Date.now() + 15_000;
  for (;;) {
    const snapshot = service.snapshot()!;
    if (check(snapshot)) return snapshot;
    if (Date.now() > end) assert.fail(`${what}: not seen; last ${JSON.stringify(snapshot).slice(0, 900)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const step = async (service: RemoteAccessRoute, title: RegExp): Promise<RouteStep> =>
  (await until(service, String(title), (snapshot) => title.test(snapshot.step?.words.title ?? ""))).step!;
const answer = (service: RemoteAccessRoute, shown: RouteStep, given: Record<string, unknown> = { approve: true }) =>
  service.answer({ generation: shown.generation, stepId: shown.id, stepRevision: shown.revision, ...given });

// One test for each computer: each list of the ways waits some seconds for the library's own file lock, and all five
// together outlast one time limit on a slow machine.
for (const [label, state, allowed] of [
  ["Tailscale is not installed", "missing", false],
  ["Tailscale is not started", "not started", false],
  ["nobody is signed in to Tailscale", "NeedsLogin", false],
  ["Tailscale does not allow a public address yet", "Running", false],
  ["Tailscale is ready", "Running", true],
] as const) {
  test(`an assistant is offered the lasting address first, the temporary ones below, and each service once: ${label}`, realLibrary, async (t) => {
    const { service } = await computer(t, state, allowed);
    const [{ ways }, { ways: plain }] = await Promise.all([service.ways({ forAssistant: true }), service.ways()]);
    assert.deepEqual([ways[0]?.lifetime, ways[0]?.reach, ways[0]?.addressMayChange], ["lasting", "internet", false]);
    assert.ok(allowed ? ways[0]!.steps === 1 : ways[0]!.steps > 1, "a way that needs a setup says that it has steps");
    assert.ok(ways.some((way) => way.lifetime === "session" && way.addressMayChange), "a temporary address is still offered");
    const names = ways.map((way) => way.words.name);
    assert.deepEqual(names, [...new Set(names)], "no way is listed twice");
    assert.equal(ways.at(-1)!.reach, "unknown", "an address the owner runs themselves comes last");
    assert.ok(ways.every((way) => way.need === "internet"));

    // Every other use of the list keeps the library's own order: what is ready now, then what needs a setup.
    assert.equal(plain[0]!.lifetime, allowed ? "lasting" : "session");
    assert.ok(plain.some((way) => way.need === "tailnet"));
  });
}

test("while Tailscale is starting there is no lasting way to recommend, and the owner's own address does not take its place", realLibrary, async (t) => {
  const { service } = await computer(t, "Starting");
  const { ways } = await service.ways({ forAssistant: true });
  assert.equal(ways[0]!.lifetime, "session");
  assert.equal(ways.at(-1)!.reach, "unknown");
});

test("from no Tailscale to a lasting address, again after somebody closed it by hand, and by itself after a restart", realLibrary, async (t) => {
  const { daemon, run, service } = await computer(t, "missing");
  const [first] = (await service.ways({ forAssistant: true })).ways;
  await service.start({ need: first!.need, way: first!.id });

  const install = await step(service, /^Install/u);
  assert.equal(install.kind, "open");
  assert.ok(install.link);
  // Said too early: the step goes away with the answer, and the same one is asked again.
  assert.equal((await answer(service, install)).step, null);
  const again = await step(service, /^Install/u);
  assert.deepEqual([again.id, again.revision, again.generation], [install.id, install.revision, install.generation]);

  // Done: the next step comes with no answer, and a late one for the step before is refused by its id.
  daemon.state = "not started";
  const begin = await step(service, /^Start/u);
  await assert.rejects(answer(service, install), { code: "step_changed" });
  assert.equal(service.snapshot()!.step?.id, begin.id);
  assert.equal(begin.kind, "approve");
  assert.ok(begin.words.help, "a step the person does on their own says that it goes on by itself");
  assert.ok(begin.facts.some((fact) => fact.id === "action.command" && fact.known), "and carries its command");

  daemon.state = "NeedsLogin";
  const signIn = await step(service, /^Sign in/u);
  assert.equal(signIn.words.help, null, "a step the library carries out has no such line");
  await answer(service, signIn);
  assert.ok((await step(service, /in your browser$/u)).link);
  daemon.signIn();
  const confirm = await step(service, /^Confirm this computer/u);
  await answer(service, confirm, { choice: confirm.options![0]!.value });
  assert.ok((await step(service, /^Allow the address/u)).link);
  daemon.allowed = true;
  const yes = await step(service, /^Turn on/u);
  assert.equal(yes.reason, "first-time");
  assert.deepEqual(daemon.config, {}, "nothing is open before the yes");
  await answer(service, yes);
  await until(service, "on", (snapshot) => snapshot.status === "on");
  assert.deepEqual(service.publishedOrigins(), [LASTING_ADDRESS]);

  daemon.closeByHand();
  const asked = await step(service, /^Turn on/u);
  assert.deepEqual([asked.kind, asked.reason], ["approve", "approval-ended"]);
  assert.ok(asked.disclosures);
  assert.deepEqual(service.stayOn(), { reason: "approval-ended", routeId: null, state: "needs-you" });
  assert.deepEqual(service.publishedOrigins(), []);
  assert.deepEqual(daemon.config, {}, "it does not open again without a new yes");
  await answer(service, asked);
  await until(service, "on again", (snapshot) => snapshot.status === "on");
  assert.deepEqual(service.publishedOrigins(), [LASTING_ADDRESS]);

  await service.release(3000);
  const next = await run();
  const back = await until(next, "on after the restart", () => next.stayOn().state === "on");
  assert.equal(back.step, null, "nothing is asked again");
  assert.deepEqual(next.publishedOrigins(), [LASTING_ADDRESS]);
});

test("a check from before the restart does not make an address on; the first one after it does", () => {
  const now = Date.now();
  const address = { url: LASTING_ADDRESS, validUntil: new Date(now + 60_000).toISOString(), verifiedAt: new Date(now - 5_000).toISOString() };
  const snapshot = { address, exposure: "published", intent: "on", status: "on" } as unknown as RouteSnapshot;
  const memory = { changedFrom: null, lastOn: null, seenAt: new Date(now - 1_000).toISOString() };
  assert.deepEqual(stayOnStatus(snapshot, memory, now, 1_000), { routeId: null, since: memory.seenAt, state: "returning" });
  assert.equal(stayOnStatus(snapshot, memory, now, 10_000).state, "on");
});
