// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Review gate: no setup action's operational value shows on the console outside its approval.
//
// A fake provider with the relay library's REAL engine (reference-implementation/test/fixtures/stay-on-world.ts)
// offers setup actions that carry operational values: a command, the host and port it connects to, the port it
// listens on, a permission scope. The test runs `forward.start`, answers each step the engine shows, and draws
// every status object the engine produced through the real Remote access page. A value may appear in the
// rendered page only inside the approval that covers its action, and only if the library put it in that
// approval's own fields.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import test, { mock } from "node:test";
import type { RouteSnapshot, RouteStep } from "@tnunamak/gozar";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { untrustedStatePathReason } from "../../../../../../reference-implementation/test/helpers/trusted-state-path.ts";
import type { requestReachability } from "./reachability-client.ts";
import { snapshot, step } from "./remote-access-snapshots.fixture.ts";

mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { canOpenOwnerPasswordWindowAction: async () => true, requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module(new URL("./reachability-client.ts", import.meta.url).href, {
  namedExports: { requestReachability: async () => { throw new Error("Use the test transport"); } },
});

const scratch = process.env.TMPDIR ?? "";
const untrusted = scratch ? untrustedStatePathReason(scratch) : "TMPDIR is not set";
const realLibrary = { skip: untrusted ? `the library refuses every state path here: ${untrusted}` : false };

/** Values no sentence of the page could contain by chance. */
const VALUES = {
  command: "helper-bin-zq9",
  connectHost: "relay-zq9.secret.invalid",
  connectPort: "58231",
  listenPort: "49173",
  scope: "tunnel:write-zq9",
};
const VALUE_LIST = Object.values(VALUES);

const operational = {
  command: [VALUES.command, "--serve", "--port", VALUES.listenPort],
  requires: [VALUES.command],
  connect: { host: VALUES.connectHost, port: Number(VALUES.connectPort), transport: "tcp", hostKeyTrust: "pinned", identity: "id-key" },
  listen: { protocol: "http", transport: "tcp", address: "127.0.0.1", port: Number(VALUES.listenPort) },
  uses: { permissions: [VALUES.scope] },
};
const base = { digest: "d", disclosure: { revision: "1", text: "Sets up a helper on this computer.", links: [] }, ...operational };
const ACTIONS = [
  { id: "a-run", kind: "gozar-runs", label: "Set up the helper", ...base },
  { id: "a-val", kind: "provide-value", label: "Name it", valueLabel: "Domain", valueFormat: "domain", ...base },
  { id: "a-sec", kind: "provide-secret", label: "Agent token", secretLabel: "Token", ...base },
  { id: "a-open", kind: "open-url", label: "Sign in", href: "https://login.example.test/x", ...base },
];

const FIXTURE_PATH = "../../../../../../reference-implementation/test/fixtures/stay-on-world.ts";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the page draws for one status object: its text and its markup (links, labels). */
async function draw(route: RouteSnapshot): Promise<string> {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://127.0.0.1:37807/settings/remote-access" });
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
  });
  const { createRoot } = await import("react-dom/client");
  const { RemoteAccessSetting } = await import("./remote-access-setting.tsx");
  const root = createRoot(dom.window.document.querySelector("#root")!);
  const data: Record<string, unknown> = {
    "/state": { passwordSet: true, route, stayOn: null },
    "/ways": { ways: [], absent: [] },
    "/host-settings": { known: false, reason: "host-supervisor-unavailable" },
    "/host-capabilities": { "host.platform": { known: true, value: "linux" } },
  };
  const request = (async (path: string) => ({ ok: true, data: data[path.split("?")[0]!] ?? {} })) as unknown as typeof requestReachability;
  try {
    await act(async () => root.render(createElement(RemoteAccessSetting, { request, appVersion: "0.0.0-test" })));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const container = dom.window.document.querySelector("#root")!;
    return `${container.textContent}\n${container.innerHTML}`;
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
}

const leaked = (drawn: string) => VALUE_LIST.filter((value) => drawn.includes(value));

type Seen = { action: string; route: RouteSnapshot };

/** Starts the real engine with one action, answers each step the owner is shown once, and keeps every distinct status it reports. */
async function walk(action: (typeof ACTIONS)[number]): Promise<Seen[]> {
  const root = await mkdtemp(join(scratch, "values-"));
  const server = http.createServer((_request, response) => response.end("app"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;
  // The path is a variable on purpose: the console's contract-value gate (lib/declared-value-names.test.ts) reads every
  // relay-library type this program resolves, and the fixture would bring in types no console page prints.
  const { FIXTURE_WAY, stayOnWorld } = (await import(FIXTURE_PATH)) as {
    FIXTURE_WAY: string;
    stayOnWorld: (input: { home: string; registryDir: string; setupActions: unknown[] }) => Promise<{
      library: { forward: unknown };
      dispose(port: number): Promise<void>;
    }>;
  };
  const world = await stayOnWorld({ home: join(root, "home"), registryDir: join(root, "reg"), setupActions: [action] });
  const seen: Seen[] = [];
  const keys = new Set<string>();
  const route = (world.library.forward as unknown as { start: (request: unknown) => { snapshot(): RouteSnapshot; answer(answer: unknown): Promise<unknown>; stop(): Promise<unknown> } }).start({
    app: "dataconnect",
    port,
    owner: "values-owner",
    way: `${FIXTURE_WAY}:session`,
    needs: { reach: "internet" },
    protection: "sign-in-required",
  });
  const answered = new Set<string>();
  try {
    // Read until the route is on, or until it has stopped changing for a while after the owner's answer (a loaded
    // machine is slow, so the wait is time, not a count of reads).
    const startedAt = Date.now();
    let changedAt = startedAt;
    while (Date.now() - startedAt < 30_000) {
      const current = route.snapshot();
      const key = JSON.stringify([current.status, current.step?.id, current.progress?.stage, current.address?.url]);
      if (!keys.has(key)) {
        keys.add(key);
        changedAt = Date.now();
        seen.push({ action: action.id, route: structuredClone(current) });
      }
      const open = current.step;
      if (open && open.kind !== "wait" && !answered.has(open.id)) {
        answered.add(open.id);
        const given = open.kind === "value" ? { value: "my.example.test" } : open.kind === "secret" ? { secret: "x" } : { approve: true };
        await route.answer({ stepId: open.id, stepRevision: open.revision, generation: open.generation, ...given }).catch(() => undefined);
        changedAt = Date.now();
      }
      if (current.status === "on" || (answered.size > 0 && Date.now() - changedAt > 3000)) break;
      await sleep(100);
    }
  } finally {
    await route.stop().catch(() => undefined);
    await world.dispose(port);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
  return seen;
}

const kindOf = (route: RouteSnapshot) => (route.status === "needs-you" ? `step:${route.step?.kind}` : route.status);

test("no setup action's operational value shows on the console outside its approval", realLibrary, async (t) => {
  const everything: Seen[] = [];
  for (const action of ACTIONS) everything.push(...(await walk(action)));
  const kinds = new Set(everything.map((item) => kindOf(item.route)));
  for (const needed of ["step:approve", "step:value", "step:secret", "step:open", "starting", "on"]) {
    assert.ok(kinds.has(needed), `the real engine showed no ${needed}; saw ${[...kinds].join(", ")}`);
  }
  await t.test("the real engine's status objects, drawn by the page", async () => {
    for (const { action, route } of everything) {
      const drawn = await draw(route);
      const ownFields = JSON.stringify([route.step?.facts, route.step?.target, route.step?.reach]);
      const approval = route.step?.kind === "approve";
      for (const value of VALUE_LIST) {
        if (approval && ownFields.includes(value)) continue;
        assert.ok(!drawn.includes(value), `${action} ${kindOf(route)}: "${value}" is on the page outside an approval`);
      }
    }
  });
  await t.test("an approval draws exactly what the library put in its own fields, no more", async () => {
    for (const { action, route } of everything.filter((item) => item.route.step?.kind === "approve")) {
      const drawn = await draw(route);
      const ownFields = JSON.stringify([route.step?.facts, route.step?.target, route.step?.reach]);
      for (const value of VALUE_LIST) assert.equal(drawn.includes(value), ownFields.includes(value), `${action} approval, "${value}"`);
    }
  });
});

test("the approval of an action shows the values it covers, as the library lists them", realLibrary, async () => {
  const approvals = (await walk(ACTIONS[0]!)).filter((item) => item.route.step?.kind === "approve");
  assert.ok(approvals.length > 0, "the real engine showed an approval");
  const approval = approvals.find((item) => item.route.step!.facts.some((fact) => fact.source === "action"));
  assert.ok(approval, "the setup approval lists the values its action acts on");
  const rows = approval.route.step!.facts.filter((fact) => fact.source === "action");
  assert.ok(rows.every((fact) => fact.id.startsWith("action.")), JSON.stringify(rows.map((fact) => fact.id)));
  const drawn = await draw(approval.route);
  for (const value of VALUE_LIST) assert.ok(drawn.includes(value), `the approval does not show "${value}"`);
});

// The checks above could only pass vacuously if the page could not show a value at all. These feed the page values the
// library did not put there and show that it keeps them out of every step but the approval, and that the check sees them.
test("the check fails when a value leaks: operational fields on a non-approval step never reach the page", async () => {
  const fields = {
    facts: [{ id: "cmd", label: "Command", value: `${VALUES.command} ${VALUES.listenPort}`, group: "g", affectsConsent: true, source: "s", asOf: null, known: true as const }],
    target: `127.0.0.1:${VALUES.listenPort}`,
    // Not one of the reach values the contract lists: a provider that sent one anyway must not see it printed.
    reach: VALUES.scope as RouteStep["reach"],
    check: { vantage: VALUES.connectHost },
    link: `https://${VALUES.connectHost}:${VALUES.connectPort}/x`,
  };
  for (const kind of ["value", "secret", "choice", "open", "wait"] as const) {
    const drawn = await draw(snapshot({ intent: "on", status: "needs-you", step: step({ kind, ...fields, words: { title: "A step", body: "Words.", help: null, field: "Field" }, options: [{ value: "a", label: "A" }] }) }));
    // The link of an open or value step is the step's own address and may show; nothing else may.
    const outside = leaked(drawn).filter((value) => !(value === VALUES.connectHost || value === VALUES.connectPort));
    assert.deepEqual(outside, [], `${kind} step shows an operational value`);
  }
  const approval = await draw(snapshot({ intent: "on", status: "needs-you", step: step({ kind: "approve", ...fields, words: { title: "Allow it", body: "Words.", help: null } }) }));
  assert.ok(approval.includes(VALUES.command) && approval.includes(VALUES.listenPort), "the same fields do show inside an approval, so the check can see them");
  const detector = leaked(`prefix ${VALUES.scope} suffix`);
  assert.deepEqual(detector, [VALUES.scope], "the leak check reports a value that is on the page");
  for (const route of [
    snapshot({ intent: "on", status: "starting", progress: { stage: "opening", words: "Opening the address" } }),
    snapshot({ intent: "on", status: "down", down: { since: null, cause: "network", retrying: true, words: "The network dropped." } }),
  ]) assert.deepEqual(leaked(await draw(route)), []);
});
