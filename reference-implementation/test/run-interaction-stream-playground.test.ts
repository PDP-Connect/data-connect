const TOP_LEVEL_REGEX_1 = /valueLength:/;
const TOP_LEVEL_REGEX_2 = /playground backend must be "cdp", "neko", or "neko-remote-cdp"/;
const TOP_LEVEL_REGEX_3 = /position:\s*fixed/;
const TOP_LEVEL_REGEX_4 = /^playground_neko_/;
const TOP_LEVEL_REGEX_5 = /^playground_neko_/;
const TOP_LEVEL_REGEX_6 = /touch-action:\s*none/;
const TOP_LEVEL_REGEX_7 = /user-select:\s*none/;
const TOP_LEVEL_REGEX_8 = /-webkit-tap-highlight-color:\s*transparent/;
const TOP_LEVEL_REGEX_9 = /\$\{CALIBRATION_BEACON_HTML\}\s*<main>/;
const TOP_LEVEL_REGEX_10 = /^data:text\/html;charset=utf-8,/;
const TOP_LEVEL_REGEX_11 = /<div aria-hidden="true" class="pdpp-calibration-beacon" data-pdpp-calibration-beacon=/;
const TOP_LEVEL_REGEX_12 = /^data:text\/html;charset=utf-8,/;
const TOP_LEVEL_REGEX_13 = /<div aria-hidden="true" class="pdpp-calibration-beacon" data-pdpp-calibration-beacon=/;
const TOP_LEVEL_REGEX_14 = /function pdppCalibrationFor\(/;
const TOP_LEVEL_REGEX_15 = /nearestBeacon:\s*nearest\.beacon\.id/;
const TOP_LEVEL_REGEX_16 = /deltaPx:\s*\{/;
const TOP_LEVEL_REGEX_17 = /hitWithinTolerance:/;
const TOP_LEVEL_REGEX_18 = /PDPP_CALIBRATION_HIT_RADIUS_PX\s*=\s*\d+/;
const TOP_LEVEL_REGEX_19 = /^data:text\/html;charset=utf-8,/;
const TOP_LEVEL_REGEX_20 = /closest\(['"]\[data-pdpp-calibration-beacon\]['"]\)/;
const TOP_LEVEL_REGEX_21 = /const pdppPlaygroundPageId = /;
const TOP_LEVEL_REGEX_22 = /pageId: pdppPlaygroundPageId,/;
const TOP_LEVEL_REGEX_23 = /pdppRecordPlaygroundEvent\(['"]calibration_init['"]/;
const TOP_LEVEL_REGEX_24 = /function pdppControlRects\(/;
const TOP_LEVEL_REGEX_25 = /controls:\s*pdppControlRects\(\)/;
const TOP_LEVEL_REGEX_26 = /pdppRecordPlaygroundEvent\(['"]ready['"]/;
const TOP_LEVEL_REGEX_27 = /pdppEmitCalibrationInit/;
const TOP_LEVEL_REGEX_28 = /window\.addEventListener\(['"]resize['"],\s*pdppQueueCalibrationInit/;
const TOP_LEVEL_REGEX_29 =
  /window\.visualViewport[\s\S]{0,200}addEventListener\(['"]resize['"],\s*pdppQueueCalibrationInit/;
const TOP_LEVEL_REGEX_30 = /window\.addEventListener\(['"]orientationchange['"],\s*pdppQueueCalibrationInit/;
const TOP_LEVEL_REGEX_31 = /window\.__pdppPlaygroundEvents/;
const TOP_LEVEL_REGEX_32 = /pdppRecordPlaygroundEvent\(['"]pointerdown['"]/;
const TOP_LEVEL_REGEX_33 = /pdppRecordPlaygroundEvent\(['"]pointerup['"]/;
const TOP_LEVEL_REGEX_34 = /pdppRecordPlaygroundEvent\(['"]click['"]/;
const TOP_LEVEL_REGEX_35 = /pdppRecordPlaygroundEvent\(['"]focusin['"]/;
const TOP_LEVEL_REGEX_36 = /pdppRecordPlaygroundEvent\(['"]focusout['"]/;
const TOP_LEVEL_REGEX_37 = /pdppRecordPlaygroundEvent\(['"]scroll['"]/;
const TOP_LEVEL_REGEX_38 = /pdppRecordPlaygroundEvent\(['"]input['"]/;
const TOP_LEVEL_REGEX_39 = /smokeTokenPresent:/;
const TOP_LEVEL_REGEX_40 = /summary\.valueLength\s*=\s*el\.value\.length/;
const TOP_LEVEL_REGEX_41 = /summary\.textLength\s*=\s*el\.textContent\.length/;
const TOP_LEVEL_REGEX_42 = /document\.elementFromPoint/;
const TOP_LEVEL_REGEX_43 = /pdppRecordPlaygroundEvent\([^)]*clipboardData\.getData/;
const TOP_LEVEL_REGEX_44 = /calibration:\s*calibration/;

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeDb, initDb } from "../server/db.ts";
import { buildAsApp } from "../server/index.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { createOwnerPasswordVerifierStore } from "../server/stores/owner-password-verifier-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { loadBrowserHelpers } from "../server/polyfill-connectors-runtime.ts";
import { createPlayground } from "../server/streaming/playground.ts";
import { createRunTargetRegistry, type RunTargetRegistry } from "../server/streaming/run-target-registry.ts";

type RegistryTarget = ReturnType<RunTargetRegistry["get"]>;
type NekoRegistryTarget = Exclude<RegistryTarget, string | null> & { start_url: string };

function requireNekoTarget(target: RegistryTarget): NekoRegistryTarget {
  assert.ok(target !== null && typeof target !== "string");
  assert.ok(typeof target.start_url === "string");
  return { ...target, start_url: target.start_url };
}

async function localBrowserFixture() {
  const profileRoot = await mkdtemp(join(tmpdir(), "playground-profile-test-"));
  const priorProfileRoot = process.env.PDPP_BROWSER_PROFILE_ROOT;
  process.env.PDPP_BROWSER_PROFILE_ROOT = profileRoot;
  const acquired: { profileName: string; port: number; released: boolean }[] = [];
  const packaged = await loadBrowserHelpers();
  const resolvePageTargetWsUrl = packaged.resolvePageTargetWsUrl;
  assert.ok(resolvePageTargetWsUrl, "the production loader must expose the packaged endpoint helper");
  const browserHelpers: typeof loadBrowserHelpers = () => Promise.resolve({
    async acquireIsolatedBrowser(options) {
      const { profileName } = options as { profileName: string };
      const port = 45101 + acquired.length;
      const item = { profileName, port, released: false };
      acquired.push(item);
      const profileDir = join(profileRoot, profileName);
      await mkdir(profileDir);
      await writeFile(join(profileDir, "DevToolsActivePort"), `${port}\n/devtools/browser/fixture\n`);
      const page = {
        port,
        close: () => Promise.resolve(),
        exposeBinding: () => Promise.resolve(),
        goto: () => Promise.resolve(),
      };
      return {
        context: { pages: () => [page], newPage: () => Promise.resolve(page) },
        release: () => {
          item.released = true;
          return Promise.resolve();
        },
      };
    },
    resolvePageTargetWsUrl: (options) => resolvePageTargetWsUrl({
      ...options,
      fetchImpl: (input) => {
        const endpoint = new URL(String(input));
        assert.equal(endpoint.origin, `http://127.0.0.1:${endpoint.port}`);
        assert.equal(endpoint.pathname, "/json");
        return Promise.resolve(Response.json([{
          type: "page",
          webSocketDebuggerUrl: `ws://127.0.0.1:${endpoint.port}/devtools/page/decoy`,
        }]));
      },
    }),
    resolveWsUrlForExactPage: (...args) => {
      const [page, endpoint] = args as [{ port: number }, { host: string; port: number }];
      assert.equal(endpoint.host, "127.0.0.1");
      assert.equal(endpoint.port, page.port);
      return `ws://127.0.0.1:${endpoint.port}/devtools/page/owned`;
    },
  });
  return {
    acquired, browserHelpers, profileRoot,
    async cleanup() {
      if (priorProfileRoot === undefined) delete process.env.PDPP_BROWSER_PROFILE_ROOT;
      else process.env.PDPP_BROWSER_PROFILE_ROOT = priorProfileRoot;
      await rm(profileRoot, { force: true, recursive: true });
    },
  };
}

test("local playground tracks two administrators on the same server independently", async () => {
  const { acquired, browserHelpers, cleanup, profileRoot } = await localBrowserFixture();
  const runTargetRegistry = createRunTargetRegistry({ sweepIntervalMs: 0 });
  const getPendingInteraction: (runId: string) => null = () => null;
  const respondToInteraction: (runId: string, input: { interaction_id: string; status: string }) => Promise<null> = async () => null;
  const controller = { getPendingInteraction, respondToInteraction };
  const collector = { runId: "fixture-ordinary-collector-run", interactionId: "fixture-collector-interaction" };
  const collectorUrl = "ws://127.0.0.1:45203/devtools/page/ordinary-collector";
  runTargetRegistry.register({ ...collector, deviceId: "fixture-collector", wsUrl: collectorUrl });
  const liveAdmins = new Set(["admin-a", "admin-b"]);
  const playground = createPlayground({
    runTargetRegistry, controller, browserHelpers,
    isLiveLocalAdmin: (subjectId) => Promise.resolve(liveAdmins.has(subjectId)),
  });
  try {
    const [first, oneMore, second] = await Promise.all([
      playground.getOrCreatePlaygroundSession({ backend: "cdp", ownerSubjectId: "admin-a" }),
      playground.getOrCreatePlaygroundSession({ backend: "cdp", ownerSubjectId: "admin-a" }),
      playground.getOrCreatePlaygroundSession({ backend: "cdp", ownerSubjectId: "admin-b" }),
    ]);
    assert.equal(first.runId, oneMore.runId, "the same administrator reuses its in-flight launch");
    assert.notEqual(first.runId, second.runId, "each administrator needs an independent local run");
    const [firstBrowser, secondBrowser] = acquired;
    assert.equal(acquired.length, 2);
    assert.ok(firstBrowser && secondBrowser);
    assert.notEqual(firstBrowser.profileName, secondBrowser.profileName);
    assert.equal(runTargetRegistry.get(first), "ws://127.0.0.1:45101/devtools/page/owned");
    assert.equal(runTargetRegistry.get(second), "ws://127.0.0.1:45102/devtools/page/owned");
    assert.equal(await playground.canAccessLocalRun(first.runId, "admin-a"), true);
    assert.equal(await playground.canAccessLocalRun(first.runId, "admin-b"), false);
    assert.equal(await playground.canAccessLocalRun(second.runId, "admin-b"), true);

    const alias = await playground.getOrCreatePlaygroundSession({ backend: "cdp", ownerSubjectId: "admin-a", fresh: true });
    assert.notEqual(alias.runId, first.runId);
    assert.equal(runTargetRegistry.get(alias), runTargetRegistry.get(first));
    await controller.respondToInteraction(alias.runId, { interaction_id: alias.interactionId, status: "cancelled" });
    assert.equal(firstBrowser.released, true);
    await assert.rejects(stat(join(profileRoot, firstBrowser.profileName)), { code: "ENOENT" });
    assert.equal(secondBrowser.released, false);
    assert.equal(runTargetRegistry.get(alias), null);
    assert.equal(runTargetRegistry.get(first), null);
    assert.equal(await playground.canAccessLocalRun(second.runId, "admin-b"), true);
    assert.equal(runTargetRegistry.get(collector), collectorUrl);

    liveAdmins.delete("admin-b");
    assert.equal(await playground.canAccessLocalRun(second.runId, "admin-b"), false);
    assert.equal(secondBrowser.released, true);
    assert.equal(runTargetRegistry.get(second), null);
    assert.equal(runTargetRegistry.get(collector), collectorUrl);

    const assistance = await playground.getOrCreatePlaygroundSession({
      backend: "cdp", ownerSubjectId: "admin-a", assistance: true,
    });
    assert.equal(controller.getPendingInteraction(assistance.runId), null);
    assert.equal(playground.hasLocalInteraction(assistance.runId, assistance.interactionId), true);
    await playground.releaseLocalAdmin("admin-a");
    assert.equal(playground.hasLocalInteraction(assistance.runId, assistance.interactionId), false);
  } finally {
    await playground.closeLocalSessions();
    await cleanup();
  }
});

test("a concurrent local launch cannot redirect the selected remote CDP playground", async (t) => {
  const { acquired, browserHelpers, cleanup } = await localBrowserFixture();
  const runTargetRegistry = createRunTargetRegistry({ sweepIntervalMs: 0 });
  let enterRemote!: () => void;
  let resumeRemote!: () => void;
  const remoteEntered = new Promise<void>((resolve) => { enterRemote = resolve; });
  const remoteMayContinue = new Promise<void>((resolve) => { resumeRemote = resolve; });
  const remotePage = {
    close: () => Promise.resolve(),
    exposeBinding: () => Promise.resolve(),
    async goto() {
      enterRemote();
      await remoteMayContinue;
    },
  };
  let remoteReleased = false;
  const previousHost = process.env.PDPP_BROWSER_CDP_HOST;
  const previousPort = process.env.PDPP_BROWSER_CDP_PORT;
  t.after(async () => {
    if (previousHost === undefined) delete process.env.PDPP_BROWSER_CDP_HOST;
    else process.env.PDPP_BROWSER_CDP_HOST = previousHost;
    if (previousPort === undefined) delete process.env.PDPP_BROWSER_CDP_PORT;
    else process.env.PDPP_BROWSER_CDP_PORT = previousPort;
    await cleanup();
  });
  const playground = createPlayground({
    runTargetRegistry,
    controller: { getPendingInteraction: () => null },
    env: { PDPP_STREAM_PLAYGROUND_NEKO_CDP_HTTP_URL: "https://neko" },
    isLiveLocalAdmin: () => Promise.resolve(true),
    async browserHelpers() {
      const local = await browserHelpers();
      return {
        ...local,
        async acquireIsolatedBrowser(...options) {
          const handle = await local.acquireIsolatedBrowser?.(...options);
          process.env.PDPP_BROWSER_CDP_HOST = "127.0.0.1";
          process.env.PDPP_BROWSER_CDP_PORT = String(acquired[0]?.port);
          return handle;
        },
        acquireBrowserForConnector(options) {
          assert.equal((options as { remoteCdpUrl: string }).remoteCdpUrl, "https://neko");
          process.env.PDPP_BROWSER_CDP_HOST = "neko";
          process.env.PDPP_BROWSER_CDP_PORT = "443";
          return Promise.resolve({
            context: { pages: () => [], newPage: () => Promise.resolve(remotePage) },
            release: () => { remoteReleased = true; return Promise.resolve(); },
          });
        },
        resolveWsUrlForExactPage(...args) {
          if (args[0] === remotePage) {
            const { host, port } = args[1] as { host: string; port: number };
            return `ws://${host}:${port}/devtools/page/remote`;
          }
          return local.resolveWsUrlForExactPage?.(...args) ?? "";
        },
      };
    },
  });
  const remote = playground.getOrCreatePlaygroundSession({ backend: "neko-remote-cdp" });
  try {
    await Promise.race([remoteEntered, remote.then(() => assert.fail("expected the remote page to be waiting"))]);
    const local = await playground.getOrCreatePlaygroundSession({ backend: "cdp", ownerSubjectId: "admin-a" });
    assert.equal(process.env.PDPP_BROWSER_CDP_PORT, "45101");
    assert.equal(runTargetRegistry.get(local), "ws://127.0.0.1:45101/devtools/page/owned");
    resumeRemote();
    const remoteSession = await remote;
    assert.equal(runTargetRegistry.get(remoteSession), "ws://neko:443/devtools/page/remote");
    await playground.closeLocalSessions();
    assert.equal(acquired[0]?.released, true);
    assert.equal(remoteReleased, false);
    assert.equal(runTargetRegistry.get(remoteSession), "ws://neko:443/devtools/page/remote");
  } finally {
    resumeRemote();
    await remote.catch(() => undefined);
    await playground.closeLocalSessions();
  }
});

test("remote CDP playground accepts WebSocket endpoints with their HTTP transport ports", async (t) => {
  for (const [url, port] of [
    ["ws://neko/devtools/browser/example", 80],
    ["wss://neko/devtools/browser/example", 443],
    ["ws://neko:9223/devtools/browser/example", 9223],
    ["wss://neko:9443/devtools/browser/example", 9443],
  ] as const) {
    await t.test(url, async () => {
      const runTargetRegistry = createRunTargetRegistry({ sweepIntervalMs: 0 });
      const playground = createPlayground({
        runTargetRegistry,
        controller: { getPendingInteraction: () => null },
        env: { PDPP_STREAM_PLAYGROUND_NEKO_CDP_HTTP_URL: url },
        browserHelpers: async () => ({
          acquireBrowserForConnector(options) {
            assert.equal((options as { remoteCdpUrl: string }).remoteCdpUrl, url);
            return Promise.resolve({
              context: { newPage: () => Promise.resolve({ goto: () => Promise.resolve() }) },
              release: () => Promise.resolve(),
            });
          },
          resolveWsUrlForExactPage(_page, endpoint) {
            assert.deepEqual(endpoint, { host: "neko", port });
            return `ws://neko:${port}/devtools/page/remote`;
          },
        }),
      });
      const session = await playground.getOrCreatePlaygroundSession({ backend: "neko-remote-cdp" });
      assert.equal(runTargetRegistry.get(session), `ws://neko:${port}/devtools/page/remote`);
    });
  }
});

test("remote CDP playground refuses unrelated transports before acquiring a browser", async () => {
  const playground = createPlayground({
    runTargetRegistry: createRunTargetRegistry({ sweepIntervalMs: 0 }),
    controller: { getPendingInteraction: () => null },
    env: { PDPP_STREAM_PLAYGROUND_NEKO_CDP_HTTP_URL: "ftp://neko:9223" },
    browserHelpers: async () => assert.fail("must reject before loading the browser helpers"),
  });
  await assert.rejects(
    playground.getOrCreatePlaygroundSession({ backend: "neko-remote-cdp" }),
    /requires an HTTP\(S\) or WebSocket endpoint/,
  );
});

test("local playground requires a live owning admin for production mint and attach", { timeout: 15_000 }, async () => {
  initDb(":memory:");
  const { acquired, browserHelpers, cleanup } = await localBrowserFixture();
  const people = createPeopleStore();
  const firstSubject = "playground-test-admin-a";
  const firstPassword = "synthetic-playground-password-a";
  const secondPassword = "synthetic-playground-password-b";
  await people.adoptInstallOwner(firstSubject);
  await people.setSignInName(firstSubject, "admin-a");
  const second = await people.createPerson({
    isAdmin: true, name: "Administrator B", signInName: "admin-b",
    subjectId: "playground-test-admin-b", verifier: await createOwnerPasswordVerifier(secondPassword),
  });
  const controller = {
    getPendingInteraction: () => null,
    respondToInteraction: async () => ({ status: "unused" }),
  } as unknown as NonNullable<NonNullable<Parameters<typeof buildAsApp>[0]>["controller"]>;
  const started = new Set<string>();
  let resumeStart!: () => void;
  let markStartEntered!: () => void;
  const holdStart = new Promise<void>((resolve) => { resumeStart = resolve; });
  const startEntered = new Promise<void>((resolve) => { markStartEntered = resolve; });
  let heldRunId: string | undefined;
  const viewers = new AbortController();
  const runTargetRegistry = createRunTargetRegistry({ sweepIntervalMs: 0 });
  const collector = { runId: "ordinary-collector", interactionId: "collector-interaction" };
  const collectorTarget = "ws://127.0.0.1:45299/devtools/page/collector";
  runTargetRegistry.register({ ...collector, deviceId: "collector-device", wsUrl: collectorTarget });
  const app = buildAsApp({
    ...TEST_INTROSPECTION_SERVER_OPTS,
    controller,
    localPlaygroundBrowserHelpers: browserHelpers,
    ownerAuthSubjectId: firstSubject,
    ownerAuthPassword: firstPassword,
    ownerPasswordVerifierStore: createOwnerPasswordVerifierStore(firstSubject),
    runTargetRegistry,
    streamingCompanionFactory: ({ run_id }) => {
      const runId = String(run_id);
      return {
        _internal: {
          getBackend: () => "cdp",
          hasInner: () => started.has(runId),
          isClosed: () => !started.has(runId),
        },
        ackFrame: () => Promise.resolve(),
        backend: "cdp",
        browser_session_id: run_id,
        dispatch: () => Promise.resolve(),
        getNekoProxyTarget: () => null,
        onEvent: () => () => undefined,
        onFrame: () => () => undefined,
        queryNekoStatus: () => Promise.resolve(null),
        readRemoteSelection: () => Promise.resolve(""),
        resolveBackend: () => Promise.resolve("cdp"),
        async start() {
          if (runId === heldRunId) {
            markStartEntered();
            await holdStart;
          }
          started.add(runId);
        },
        stop: () => {
          started.delete(runId);
          return Promise.resolve();
        },
      };
    },
  });

  async function signIn(signInName: string, password: string) {
    const response = await app.fastify.inject({
      method: "POST", url: "/owner/login", payload: { signInName, password },
      headers: { accept: "application/json", "content-type": "application/json" },
    });
    const session = response.cookies.find((cookie) => cookie.name === "pdpp_owner_session");
    assert.ok(session, `expected sign-in to succeed (${response.statusCode})`);
    return `${session.name}=${session.value}`;
  }
  const send = (url: string, cookie: string, payload: object) => app.fastify.inject({
    method: "POST", url, payload, headers: { cookie, accept: "application/json", "content-type": "application/json" },
  });
  async function launch(cookie: string) {
    const response = await send("/_ref/dev/playground/session", cookie, { backend: "cdp" });
    assert.equal(response.statusCode, 200);
    return response.json() as { run_id: string; interaction_id: string };
  }
  const mint = (run: Awaited<ReturnType<typeof launch>>, cookie: string) =>
    send(`/_ref/runs/${run.run_id}/run-interaction-stream`, cookie, { interaction_id: run.interaction_id });

  try {
    const asUrl = await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    async function openViewer(path: string, cookie: string) {
      const response = await fetch(new URL(path, asUrl), {
        headers: { cookie }, signal: AbortSignal.any([viewers.signal, AbortSignal.timeout(8_000)]),
      });
      assert.equal(response.status, 200);
      assert.ok(response.body);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let received = "";
      return async (until?: string) => {
        while (!until || !received.includes(until)) {
          const next = await reader.read();
          if (next.done) {
            assert.equal(until, undefined, `viewer closed before ${until}`);
            break;
          }
          received += decoder.decode(next.value, { stream: true });
        }
        return received;
      };
    }
    const a = await signIn("admin-a", firstPassword);
    const b = await signIn("admin-b", secondPassword);
    const aRun = await launch(a);
    const bRun = await launch(b);
    assert.notEqual(aRun.run_id, bRun.run_id);
    const aMinted = await mint(aRun, a);
    const bMinted = await mint(bRun, b);
    assert.equal(aMinted.statusCode, 201);
    assert.equal(bMinted.statusCode, 201);
    assert.equal((await mint(aRun, b)).statusCode, 409);
    const aPath = aMinted.json().viewer_path as string;
    assert.equal((await app.fastify.inject({ url: aPath, headers: { cookie: b } })).statusCode, 401);

    const bPath = bMinted.json().viewer_path as string;
    const aViewer = await openViewer(aPath, a);
    const bViewer = await openViewer(bPath, b);
    assert.ok((await aViewer("event: backend_ready")).includes(aRun.run_id));
    assert.ok((await bViewer("event: backend_ready")).includes(bRun.run_id));
    const role = `/owner/people/${second.personId}/role`;
    assert.equal((await send(role, a, { role: "person" })).statusCode, 204);
    await bViewer();
    assert.deepEqual([...started], [aRun.run_id]);
    assert.equal(acquired[1]?.released, true, "demotion releases the browser without another viewer request");
    assert.equal((await app.fastify.inject({ url: bPath, headers: { cookie: b } })).statusCode, 401);
    assert.equal((await mint(bRun, b)).statusCode, 409);
    assert.equal(acquired[0]?.released, false);

    assert.equal((await send(role, a, { role: "admin" })).statusCode, 204);
    const raced = await launch(b);
    heldRunId = raced.run_id;
    const racedMint = await mint(raced, b);
    assert.equal(racedMint.statusCode, 201);
    const racedViewer = await openViewer(racedMint.json().viewer_path as string, b);
    await startEntered;
    const demotion = send(role, a, { role: "person" });
    const racedEvents = await racedViewer();
    assert.ok(racedEvents.includes("event: attached"));
    assert.ok(!racedEvents.includes("event: backend_ready"));
    resumeStart();
    assert.equal((await demotion).statusCode, 204);
    assert.deepEqual([...started], [aRun.run_id]);
    assert.equal(acquired[2]?.released, true);
    assert.equal(runTargetRegistry.get({ runId: raced.run_id, interactionId: raced.interaction_id }), null);
    assert.equal(runTargetRegistry.get(collector), collectorTarget);

    assert.equal((await send(role, a, { role: "admin" })).statusCode, 204);
    const removed = await launch(b);
    const removedMint = await mint(removed, b);
    assert.equal(removedMint.statusCode, 201);
    const removedViewer = await openViewer(removedMint.json().viewer_path as string, b);
    await removedViewer("event: backend_ready");
    const access = `/owner/people/${second.personId}/access`;
    assert.equal((await send(access, a, { action: "remove" })).statusCode, 204);
    await removedViewer();
    assert.deepEqual([...started], [aRun.run_id]);
    assert.equal(acquired[3]?.released, true);
    assert.equal(runTargetRegistry.get(collector), collectorTarget);
    assert.equal((await mint(aRun, a)).statusCode, 201);
  } finally {
    resumeStart();
    viewers.abort();
    await app.fastify.close();
    await cleanup();
    closeDb();
  }
});

test("stream playground n.eko backend mints a fresh session per call (never cached)", async () => {
  // SLVP fidelity: a real connector's manual_action interactions each get a
  // new runId from the controller. The playground's n.eko backend mirrors
  // this — repeated calls produce distinct (runId, interactionId) pairs so
  // the run-target registry's lifetime/eviction semantics behave the same
  // as a real connector run. The cdp/neko-remote-cdp backends cache because
  // they each own a browser process that's expensive to launch; n.eko does
  // not own the Chromium (n.eko itself does), so there's nothing to reuse.
  //
  // This test previously asserted `cached === session` (cache hit). That
  // accidentally passed only when two consecutive Date.now() calls landed
  // in the same millisecond — the keying asymmetry returned the prior
  // entry. Fixing the asymmetry exposes the original intent.
  const runTargetRegistry = createRunTargetRegistry({
    now: () => 1000,
    sweepIntervalMs: 0,
  });
  const controller = {
    getPendingInteraction(_runId?: string) {
      return null;
    },
  };
  const baseUrl = "http://neko:8080/neko";
  const playground = createPlayground({
    controller,
    env: {
      PDPP_NEKO_BASE_URL: baseUrl,
    },
    runTargetRegistry,
  });

  const session = await playground.getOrCreatePlaygroundSession({ backend: "neko" });
  // Re-mint; this MUST be a different session.
  const second = await playground.getOrCreatePlaygroundSession({ backend: "neko" });

  assert.notStrictEqual(session, second);
  assert.notEqual(session.runId, second.runId);
  assert.equal(session.backend, "neko");
  assert.equal(second.backend, "neko");
  assert.match(session.runId, TOP_LEVEL_REGEX_4);
  assert.match(second.runId, TOP_LEVEL_REGEX_5);

  // Both sessions must be registered in the run-target registry — and both
  // must be discoverable by the controller shim. The shim is what allows
  // the streaming-mint route to accept a synthetic playground runId; if a
  // session weren't reachable, opening the stream URL would 404.
  for (const s of [session, second]) {
    const target = requireNekoTarget(runTargetRegistry.get({ interactionId: s.interactionId, runId: s.runId }));
    assert.equal(target.backend, "neko", `target.backend for ${s.runId}`);
    assert.equal(target.base_url, baseUrl, `target.base_url for ${s.runId}`);
    assert.equal(target.cdp_http_url, "http://neko:9223/", `target.cdp_http_url for ${s.runId}`);
    assert.match(target.start_url, TOP_LEVEL_REGEX_19);
    assert.deepEqual(
      controller.getPendingInteraction(s.runId),
      {
        connector_id: "playground:dev",
        interaction_id: s.interactionId,
        kind: "manual_action",
        run_id: s.runId,
        stream: null,
      },
      `controller shim must resolve ${s.runId}`
    );
  }

  await assert.rejects(() => playground.getOrCreatePlaygroundSession({ backend: "unknown" }), TOP_LEVEL_REGEX_2);
});

test("stream playground HTML installs five fixed-positioned calibration beacons with stable ids", async () => {
  // Five beacons at known visualViewport-relative positions: TL, TR,
  // BL, BR, and CENTER. Each carries a stable data-beacon-id and is
  // discoverable via the data-pdpp-calibration-beacon attribute. CSS
  // pins them with position: fixed so their on-screen pixel position
  // is exactly the visualViewport corner regardless of scroll. This
  // is the ground-truth surface the operator uses to verify whether
  // the user-visible pixel maps to the same coords the remote
  // hit-tested at — a feedback loop the prior arithmetic-only
  // telemetry could not close.
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const { dirname, resolve } = await import("node:path");
  const here = dirname(fileURLToPath(import.meta.url));
  const src = await readFile(resolve(here, "..", "server", "streaming", "playground.ts"), "utf8");
  for (const beaconId of ["tl", "tr", "bl", "br", "center"]) {
    assert.match(
      src,
      new RegExp(`data-pdpp-calibration-beacon=""\\s+data-beacon-id="${beaconId}"`),
      `beacon id="${beaconId}" present in HTML`
    );
    assert.match(
      src,
      new RegExp(`\\.pdpp-calibration-beacon\\[data-beacon-id="${beaconId}"\\]`),
      `beacon id="${beaconId}" has CSS positioning rule`
    );
  }
  assert.match(src, TOP_LEVEL_REGEX_3, "beacons use position: fixed (visualViewport-anchored)");
  // The beacons must NOT sit on the exact viewport edges — Android and
  // iOS reserve the outer 16-20px for system gestures (back-swipe,
  // multitasking, notification shade). 24px keeps the touch target
  // safely inside the OS-respected page area, even on devices with
  // curved displays.
  for (const corner of ["tl", "tr", "bl", "br"]) {
    const re = new RegExp(
      `\\.pdpp-calibration-beacon\\[data-beacon-id="${corner}"\\]\\s*\\{[^}]*\\b(?:top|right|bottom|left):\\s*24px`
    );
    assert.match(src, re, `beacon id="${corner}" inset by 24px from the viewport edge`);
  }
  // Block native gestures on the beacon itself: scroll-pan, long-press
  // selection, and double-tap zoom can each masquerade as miss-presses
  // and corrupt the calibration signal.
  assert.match(src, TOP_LEVEL_REGEX_6, "beacons disable native touch gestures");
  assert.match(src, TOP_LEVEL_REGEX_7, "beacons disable text selection");
  assert.match(src, TOP_LEVEL_REGEX_8, "beacons disable WebKit tap highlight");
  // The beacon ring is part of the visualViewport, not the document
  // flow, so they MUST NOT be inside the <main> grid (which would
  // change layout under landscape media queries).
  assert.match(src, TOP_LEVEL_REGEX_9, "beacons render before <main>, outside the grid layout");
});

test("stream playground registers calibration beacons only for debug sessions", async () => {
  const runTargetRegistry = createRunTargetRegistry({
    now: () => 1000,
    sweepIntervalMs: 0,
  });
  const controller = {
    getPendingInteraction(_runId?: string) {
      return null;
    },
  };
  const playground = createPlayground({
    controller,
    env: {
      PDPP_NEKO_BASE_URL: "http://neko:8080/neko",
    },
    runTargetRegistry,
  });

  const normal = await playground.getOrCreatePlaygroundSession({ backend: "neko" });
  const normalTarget = requireNekoTarget(
    runTargetRegistry.get({ interactionId: normal.interactionId, runId: normal.runId })
  );
  const normalHtml = decodeURIComponent(normalTarget.start_url.replace(TOP_LEVEL_REGEX_10, ""));
  assert.doesNotMatch(normalHtml, TOP_LEVEL_REGEX_11, "normal playground omits beacon hit targets");

  const debug = await playground.getOrCreatePlaygroundSession({ backend: "neko", streamDebug: "1" });
  const debugTarget = requireNekoTarget(
    runTargetRegistry.get({ interactionId: debug.interactionId, runId: debug.runId })
  );
  const debugHtml = decodeURIComponent(debugTarget.start_url.replace(TOP_LEVEL_REGEX_12, ""));
  assert.match(debugHtml, TOP_LEVEL_REGEX_13, "debug playground includes beacon hit targets");
});

test("stream playground records calibration data on every pointer/click event", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const { dirname, resolve } = await import("node:path");
  const here = dirname(fileURLToPath(import.meta.url));
  const src = await readFile(resolve(here, "..", "server", "streaming", "playground.ts"), "utf8");
  // The calibration helper must compute nearest-beacon delta and a
  // hit-within-tolerance boolean. Without these the operator can't
  // tell from JSONL alone whether the user successfully pressed the
  // beacon they aimed at.
  assert.match(src, TOP_LEVEL_REGEX_14, "pdppCalibrationFor helper exists");
  assert.match(src, TOP_LEVEL_REGEX_15, "reports nearestBeacon id");
  assert.match(src, TOP_LEVEL_REGEX_16, "reports deltaPx { x, y, distance }");
  assert.match(src, TOP_LEVEL_REGEX_17, "reports hitWithinTolerance boolean");
  assert.match(src, TOP_LEVEL_REGEX_18, "tolerance radius is an explicit constant (not a magic number)");
  // pdppPointerExtras must enrich the event with the calibration field
  // — the per-event surface the adapter drains via the status poll.
  const extrasFn = src.split("function pdppPointerExtras(")[1]?.split("\nfunction ")[0] ?? "";
  assert.match(extrasFn, TOP_LEVEL_REGEX_44, "pointer events carry calibration field");
  assert.match(extrasFn, TOP_LEVEL_REGEX_20, "beaconUnderPoint resolved via elementFromPoint().closest()");
  // Every event carries a per-page-load identifier so the viewer
  // dedupe survives a remote reload (n.eko Page.navigate, manual
  // refresh) without silently dropping the new page's events.
  assert.match(src, TOP_LEVEL_REGEX_21, "playground generates a per-page-load identifier");
  assert.match(src, TOP_LEVEL_REGEX_22, "every recorded event is stamped with pageId");
  // calibration_init must fire once at script boot so the operator
  // gets the authoritative beacon coordinates exactly once per page
  // load via the next status drain.
  assert.match(src, TOP_LEVEL_REGEX_23, "calibration_init event fires at script boot to publish beacon registry");
  assert.match(src, TOP_LEVEL_REGEX_24, "debug telemetry exposes control rectangles for smoke targeting");
  assert.match(src, TOP_LEVEL_REGEX_25, "calibration_init includes control rectangles for counter/input targeting");
  assert.match(src, TOP_LEVEL_REGEX_26, "ready event publishes playground telemetry readiness");
  // And it must re-emit on resize / visualViewport.resize / orientation
  // change. Without these, beacon coordinates captured at boot reflect
  // the pre-emulation X-server layout rather than the post-emulation
  // page the user actually interacts with — symptom: "I tapped four
  // beacons and then the page changed and they vanished."
  assert.match(src, TOP_LEVEL_REGEX_27, "calibration_init emit helper is named so it can be reused on resize");
  assert.match(src, TOP_LEVEL_REGEX_28, "calibration_init re-emits on window resize");
  assert.match(src, TOP_LEVEL_REGEX_29, "calibration_init re-emits on visualViewport resize");
  assert.match(src, TOP_LEVEL_REGEX_30, "calibration_init re-emits on orientationchange");
});

test("stream playground HTML installs a __pdppPlaygroundEvents ring buffer for click/focus/scroll telemetry", async () => {
  // Inline source check: the playground page must record pointerdown,
  // pointerup, click, focusin, focusout, and scroll into the
  // ring buffer used by the n.eko adapter to surface remote-side
  // telemetry. The buffer must NOT log raw text, selected text, or
  // clipboard contents; it summarises target elements by tag/role/id/
  // class plus length-only fields. This test pins those invariants
  // by source-shape assertions so a future contributor can't quietly
  // regress to logging raw input values.
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const { dirname, resolve } = await import("node:path");
  const here = dirname(fileURLToPath(import.meta.url));
  const src = await readFile(resolve(here, "..", "server", "streaming", "playground.ts"), "utf8");
  assert.match(src, TOP_LEVEL_REGEX_31, "playground exposes the ring buffer");
  assert.match(src, TOP_LEVEL_REGEX_32, "records pointerdown");
  assert.match(src, TOP_LEVEL_REGEX_33, "records pointerup");
  assert.match(src, TOP_LEVEL_REGEX_34, "records click");
  assert.match(src, TOP_LEVEL_REGEX_35, "records focusin");
  assert.match(src, TOP_LEVEL_REGEX_36, "records focusout");
  assert.match(src, TOP_LEVEL_REGEX_37, "records scroll");
  assert.match(src, TOP_LEVEL_REGEX_38, "records input");
  assert.match(src, TOP_LEVEL_REGEX_39, "input telemetry can prove smoke-token delivery without logging raw text");
  assert.match(src, TOP_LEVEL_REGEX_1, "input telemetry reports length-only input state");
  // Privacy: text content / selection / clipboard payloads are NEVER
  // logged. We summarise via lengths only.
  assert.match(src, TOP_LEVEL_REGEX_40, "value reported only by length");
  assert.match(src, TOP_LEVEL_REGEX_41, "text content reported only by length");
  // The pointer-extras helper must call elementFromPoint so we can
  // catch wrong-position press cases (target differs from element-at-
  // point indicates a coordinate mismatch).
  assert.match(src, TOP_LEVEL_REGEX_42, "records elementAtPoint for wrong-target detection");
  // The full-text playground ring buffer must NOT capture clipboard
  // payload content; the existing local logEvent paste handler is
  // unrelated and stays as a developer convenience.
  assert.doesNotMatch(src, TOP_LEVEL_REGEX_43);
});
