// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The rule for the selected way: whatever state preparing it ends in, the page shows its one action or
// the block that stops it, under the list of ways. A way selected with neither is a fault.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import type { requestReachability } from "./reachability-client.ts";
import { publicError } from "./reachability-errors.ts";
import { libraryWayFacts } from "./real-gozar-shapes.fixture.ts";

mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module(new URL("./reachability-client.ts", import.meta.url).href, {
  namedExports: {
    requestReachability: async () => {
      throw new Error("Use the test transport");
    },
  },
});

type Result = Awaited<ReturnType<typeof requestReachability>>;
type Call = { url: string; body?: Record<string, unknown> };
const ok = (data: unknown): Result => ({ ok: true, data });
const fail = (code: string): Result => ({ ok: false, ...publicError(code, "The server's own words") });

const fact = { id: "Cost", group: "cost", label: "Cost", known: true, value: "free", source: "provider", asOf: null };
const candidate = {
  providerId: "localhost-run",
  display: { label: "Temporary address", description: "", needs: "" },
  consentFactsDigest: "digest-1",
  expiresAt: "2999-01-01T00:00:00.000Z",
  eligible: true,
  facts: [fact],
  consent: {
    consentFactsDigest: "digest-1",
    scope: { kind: "route", query: { target: "127.0.0.1:1", expectedOrigin: null, usage: { kind: "session", lifetimeMs: 3_600_000 } } },
    facts: [fact],
    disclosures: { traffic: { providerCanReadPayload: true }, cost: { kind: "free", summary: "Free" }, address: { stability: "ephemeral" } },
  },
};
const review = { id: "rev-1", kind: "route", candidate };
const provider = {
  providerId: "localhost-run",
  ...libraryWayFacts("localhost-run"),
  label: "Temporary address",
  reach: "internet",
  transport: "https",
  availability: { session: { state: "available", reason: "" } },
  configuration: { revision: "r1", actions: [], inputRequirements: [], values: {}, credentials: {} },
  facts: [],
  prerequisites: [],
};
const catalog = { catalogRevision: "c1", observedAt: "x", schemaVersion: 1, providers: [provider] };
const action = (over: Record<string, unknown> = {}) => ({
  id: "act-1",
  kind: "gozar-runs",
  label: "Step",
  digest: "act-digest",
  disclosure: { revision: "1", text: "", links: [] },
  consent: {
    consentFactsDigest: "act-facts",
    facts: [],
    disclosures: { action: {} },
    scope: { kind: "setup", actionId: "act-1", actionDigest: "act-digest", disclosureRevision: "1" },
  },
  ...over,
});
const draftWith = (actions: unknown[], inputRequirements: unknown[] = []) => ({
  draftId: "d-1",
  configuration: { revision: "r2", actions, inputRequirements, values: {}, credentials: {} },
});
const effectful = action({ effects: { writes: [], networkOrigins: ["https://x.invalid"], requiresPrivilege: false, restartRequired: false } });
const originInput = { actionId: "act-1", id: "origin", kind: "https-origin", label: "Origin", secret: false, required: true };

type Handler = (call: Call) => Result | Promise<Result>;
function host(over: Record<string, Result | Handler> = {}): Handler {
  const table: Record<string, Result | Handler> = {
    "/catalog": ok(catalog),
    "/state": ok({ routes: [], reasons: {}, starting: false, services: [] }),
    "/host-settings": ok({ known: false, reason: "unavailable" }),
    "/host-capabilities": ok({ "host.platform": { known: true, value: "linux" } }),
    "/drafts": ok(draftWith([])),
    "/drafts/d-1/commit": ok(draftWith([]).configuration),
    "/drafts/d-1/review": ok(review),
    ...over,
  };
  return (call) => {
    const hit = table[call.url.split("?")[0]!];
    if (!hit) return fail("route_not_found");
    return typeof hit === "function" ? hit(call) : hit;
  };
}

async function withScreen<T>(
  handler: Handler,
  run: (screen: { container: Element; calls: Call[]; settle: () => Promise<void>; text: () => string }) => Promise<T>,
  props: Record<string, unknown> = {}
): Promise<T> {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement, HTMLInputElement: dom.window.HTMLInputElement });
  // Loaded after the window exists: React DOM reads `window` when it loads, and without one it never listens for typing.
  const { createRoot } = await import("react-dom/client");
  const { RemoteAccessSetting } = await import("./remote-access-setting.tsx");
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  const calls: Call[] = [];
  const request = (async (url: string, body?: Record<string, unknown>) => {
    calls.push({ url, ...(body ? { body } : {}) });
    return handler({ url, ...(body ? { body } : {}) });
  }) as typeof requestReachability;
  const settle = () => act(async () => {});
  try {
    await act(async () => root.render(createElement(RemoteAccessSetting, { request, appVersion: "0.0.0-test", ...props })));
    await settle();
    return await run({ container, calls, settle, text: () => container.textContent ?? "" });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
}

const underListButtons = (container: Element) => [...container.querySelectorAll("button")].map((node) => node.textContent ?? "");

/** What sits under the list of ways: its buttons and its alerts. */
function underList(container: Element) {
  const list = container.querySelector("[aria-label='Choose a way']");
  assert.ok(list, "the list of ways is on screen");
  const after = (node: Element) => !list.contains(node) && Boolean(list.compareDocumentPosition(node) & 4);
  return {
    buttons: [...container.querySelectorAll("button")].filter(after).map((node) => node.textContent ?? ""),
    alerts: [...container.querySelectorAll("[role=alert]")].filter(after).map((node) => node.textContent ?? ""),
    checking: [...container.querySelectorAll("[role=status]")].filter(after).some((node) => /Checking this computer/.test(node.textContent ?? "")),
  };
}

// Every way of ending a preparation: a ready review, an allow step of each kind, and each failure the host can give.
const states: { name: string; handler: Handler; expect: RegExp }[] = [
  { name: "ready", handler: host(), expect: /Turn on remote access/ },
  { name: "an install step", handler: host({ "/drafts": ok(draftWith([effectful])) }), expect: /^Allow$/ },
  { name: "an address the person runs", handler: host({ "/drafts": ok(draftWith([effectful], [originInput])) }), expect: /Check and turn on/ },
  ...["host_path_too_long", "internal_error", "provider_unavailable", "host_supervisor_unavailable", "configuration_stale", "consent_expired", "reachability_unavailable", "some_code_nobody_named"].map(
    (code) => ({ name: `a failure: ${code}`, handler: host({ "/drafts": fail(code) }), expect: /Copy details for support|Try again|Review|Restart/ })
  ),
  {
    name: "a folder the app cannot repair",
    handler: host({
      "/drafts": fail("unsafe_state_path"),
      "/state-paths": ok({ paths: [{ path: "/data/parent", fixable: false }] }),
    }),
    expect: /Try again/,
  },
];

for (const { name, handler, expect } of states) {
  test(`the selected way shows its action or the block that stops it: ${name}`, async () => {
    await withScreen(handler, async ({ container }) => {
      assert.ok(container.querySelector("[aria-label='Choose a way'] input:checked"), "a way is selected");
      const shown = underList(container);
      assert.ok(!shown.checking, "the check has ended");
      const labels = [...shown.buttons, ...shown.alerts];
      assert.ok(labels.length > 0, `nothing under the list for ${name}`);
      assert.ok(labels.some((label) => expect.test(label)), `${labels.join(" | ")} does not match ${expect}`);
    });
  });
}

test("a failed preparation is not a page-level notice above the list", async () => {
  await withScreen(host({ "/drafts": fail("host_path_too_long") }), async ({ container, text }) => {
    const list = container.querySelector("[aria-label='Choose a way']")!;
    const above = [...container.querySelectorAll("[role=alert]")].filter((node) => !(list.compareDocumentPosition(node) & 4));
    assert.deepEqual(above.map((node) => node.textContent), []);
    assert.match(text(), /has a path that is too long\./);
  });
});

test("the address form has one field, one sentence and one button, and prints nothing from the dependency", async () => {
  const noisy = action({
    effects: { writes: [], networkOrigins: [], requiresPrivilege: false, restartRequired: false },
    disclosure: { revision: "1", text: "Gozar creates and deletes nothing. privacy Payload readers Architecture classification Date not recorded", links: [] },
  });
  await withScreen(host({ "/drafts": ok(draftWith([noisy], [originInput])) }), async ({ container, text }) => {
    const form = container.querySelector("[aria-label='Your own address']")!;
    assert.ok(form);
    assert.equal(form.querySelectorAll("input").length, 1);
    assert.match(form.textContent!, /Your HTTPS address/);
    assert.match(form.textContent!, /DataConnect checks that this address reaches this computer\. It changes nothing on your side\./);
    assert.deepEqual([...form.querySelectorAll("button")].map((node) => node.textContent), ["Check and turn on"]);
    assert.doesNotMatch(text(), /Gozar|Payload readers|Architecture classification|Date not recorded|privacy|\bAllow\b/);
  });
});

for (const [name, inputs] of [["the address form", [originInput]], ["the Allow card", []]] as const) {
  test(`${name} offers a Try again that reads the step again when its details did not load`, async () => {
    const bare = action({ consent: undefined, effects: { writes: [], networkOrigins: ["https://x.invalid"], requiresPrivilege: false, restartRequired: false } });
    let reads = 0;
    const handler = host({
      "/drafts": () => {
        reads += 1;
        return ok(draftWith([reads === 1 ? bare : effectful], [...inputs]));
      },
    });
    await withScreen(handler, async ({ container, settle, text }) => {
      assert.match(text(), /We couldn't load this (step's|service's) details\. Try again\./);
      const retry = [...container.querySelectorAll("button")].find((node) => node.textContent === "Try again");
      assert.ok(retry, "the notice has a Try again control");
      assert.equal(retry.disabled, false);
      const before = reads;
      await act(async () => retry.click());
      await settle();
      assert.ok(reads > before, "Try again reads the step again");
      assert.doesNotMatch(text(), /We couldn't load this/);
    });
  });
}

test("a step's own words never name the dependency, whichever form shows them", async () => {
  const install = action({
    effects: { writes: [], networkOrigins: ["https://x.invalid"], requiresPrivilege: false, restartRequired: false },
    disclosure: { revision: "1", text: "Gozar sets up the tunnel.", links: [] },
  });
  await withScreen(host({ "/drafts": ok(draftWith([install])) }), async ({ text }) => {
    assert.match(text(), /DataConnect sets up the tunnel\./);
    assert.doesNotMatch(text(), /gozar/i);
  });
});

test("a preparation that never settles ends in a block with Try again, and a late answer from it is ignored", async () => {
  let release: (value: Result) => void = () => {};
  let first = true;
  const handler = host({
    "/drafts": () => {
      if (!first) return ok(draftWith([]));
      first = false;
      return new Promise<Result>((resolve) => { release = resolve; });
    },
  });
  await withScreen(handler, async ({ container, calls, settle, text }) => {
    assert.match(text(), /Checking this computer/);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });
    const shown = underList(container);
    assert.ok(!shown.checking, "the wait has ended");
    assert.ok(shown.alerts.some((alert) => /This is taking longer than it should\./.test(alert)), shown.alerts.join(" | "));
    assert.ok(shown.buttons.includes("Try again"), shown.buttons.join(" | "));
    // The first request answers after the deadline: it changes nothing on the page.
    await act(async () => release(ok(draftWith([effectful]))));
    await settle();
    assert.ok(!underList(container).buttons.includes("Allow"), "a late answer from a cancelled attempt is ignored");
    const retry = [...container.querySelectorAll("button")].find((node) => node.textContent === "Try again")!;
    await act(async () => retry.click());
    await settle();
    assert.equal(calls.filter((call) => call.url === "/drafts").length, 2, "Try again prepares again");
    assert.match(text(), /Turn on remote access/);
  }, { prepareDeadlineMs: 40 });
});

test("where remote access cannot run, the page says so in one sentence and lists no ways", async () => {
  const handler = host({ "/host-capabilities": ok({ "host.platform": { known: true, value: "win32" } }) });
  await withScreen(handler, async ({ container, calls, text }) => {
    assert.equal(container.querySelector("[aria-label='Choose a way']"), null, "no list of ways, empty or not");
    assert.equal(container.querySelectorAll("input[type=radio]").length, 0);
    assert.match(text(), /Remote access isn't available on Windows yet\./);
    assert.match(text(), /Assistants that run on this computer can still connect to DataConnect here\./);
    assert.equal(container.querySelectorAll("button").length, 0, "no button that leads nowhere");
    assert.equal(container.querySelectorAll("[role=alert]").length, 0, "this is a fact, not a failure");
    assert.equal(calls.filter((call) => call.url === "/drafts").length, 0, "nothing is prepared");
  });
  for (const platform of ["linux", "darwin"]) {
    await withScreen(host({ "/host-capabilities": ok({ "host.platform": { known: true, value: platform } }) }), async ({ container }) => {
      assert.ok(container.querySelector("[aria-label='Choose a way']"), `${platform} lists its ways`);
    });
  }
});

test("turning on waits for a platform the host confirmed: missing, unknown, malformed or not yet read prepares nothing", async () => {
  const unconfirmed: [string, Result | Handler][] = [
    ["missing", ok({})],
    ["unknown", ok({ "host.platform": { known: false, reason: "host-capability-undeclared" } })],
    ["malformed: a number", ok({ "host.platform": { known: true, value: 42 } })],
    ["malformed: empty", ok({ "host.platform": { known: true, value: "" } })],
    ["malformed: no value", ok({ "host.platform": { known: true } })],
    ["malformed: not an object", ok({ "host.platform": "linux" })],
  ];
  for (const [name, answer] of unconfirmed) {
    await withScreen(host({ "/host-capabilities": answer }), async ({ container, calls, text }) => {
      assert.match(text(), /can't tell what kind of computer this is, so remote access can't be turned on here\./, name);
      assert.equal(calls.filter((call) => call.url === "/drafts").length, 0, `${name}: nothing is prepared`);
      assert.ok(!underListButtons(container).includes("Turn on remote access"), `${name}: no way to turn on`);
      assert.equal(container.querySelector("[aria-label='Choose a way']"), null, name);
    });
  }
  const never = new Promise<Result>(() => {});
  await withScreen(host({ "/host-capabilities": () => never }), async ({ container, calls, text }) => {
    assert.match(text(), /Checking this computer/);
    assert.equal(calls.filter((call) => call.url === "/drafts").length, 0, "nothing is prepared before the host says what it runs on");
    assert.ok(![...container.querySelectorAll("button")].some((node) => /Turn on remote access|^Allow$/.test(node.textContent ?? "")));
  });
});

function typeInto(input: HTMLInputElement, value: string) {
  const view = input.ownerDocument.defaultView!;
  Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new view.Event("input", { bubbles: true }));
}

test("Check and turn on never carries over: a check that failed leaves the next ready review waiting for a click", async () => {
  let drafts = 0;
  const handler = host({
    "/drafts": () => {
      drafts += 1;
      if (drafts === 1) return ok(draftWith([effectful], [originInput]));
      return drafts === 2 ? fail("provider_unavailable") : ok(draftWith([]));
    },
    "/drafts/d-1/actions/act-1": ok(draftWith([]).configuration),
    "/operations": ok({ operationId: "op-1" }),
  });
  await withScreen(handler, async ({ container, calls, settle, text }) => {
    const form = container.querySelector("[aria-label='Your own address']")!;
    await act(async () => typeInto(form.querySelector("input")!, "https://example.test"));
    const check = [...container.querySelectorAll("button")].find((node) => node.textContent === "Check and turn on")!;
    await act(async () => check.click());
    await settle();
    assert.equal(drafts, 2, "the check ran and its preparation failed");
    const retry = [...container.querySelectorAll("button")].find((node) => node.textContent === "Try again")!;
    await act(async () => retry.click());
    await settle();
    assert.equal(drafts, 3, "the next preparation is ready");
    assert.match(text(), /Turn on remote access/);
    assert.equal(calls.filter((call) => call.url === "/operations").length, 0, "nothing turned on without a click");
  });
});

test("Check and turn on belongs to the way it was pressed on: a pick that lands while the check runs is not turned on", async () => {
  const running = (() => {
    let resolve!: (value: Result) => void;
    const promise = new Promise<Result>((done) => (resolve = done));
    return { promise, resolve };
  })();
  let drafted = "";
  const handler = host({
    "/catalog": ok({ ...catalog, providers: [provider, { ...provider, providerId: "cloudflare-named", label: "Cloudflare", ...libraryWayFacts("cloudflare-named") }] }),
    "/drafts": (call) => {
      drafted = String(call.body?.providerId);
      return ok(drafted === "localhost-run" ? draftWith([effectful], [originInput]) : draftWith([]));
    },
    "/drafts/d-1/review": () => ok({ ...review, candidate: { ...candidate, providerId: drafted } }),
    "/drafts/d-1/actions/act-1": () => running.promise,
    "/operations": ok({ operationId: "op-1" }),
  });
  await withScreen(handler, async ({ container, calls, settle, text }) => {
    const form = container.querySelector("[aria-label='Your own address']")!;
    await act(async () => typeInto(form.querySelector("input")!, "https://example.test"));
    const check = [...container.querySelectorAll("button")].find((node) => node.textContent === "Check and turn on")!;
    const other = [...container.querySelectorAll("label")].find((node) => /Cloudflare/.test(node.textContent ?? ""))?.querySelector("input");
    assert.ok(other, "another way can be picked");
    // The pick lands in the same turn as the click, before the page has drawn the busy state that disables the radios.
    await act(async () => {
      check.click();
      other.click();
    });
    await act(async () => running.resolve(ok(draftWith([]).configuration)));
    await settle();
    await settle();
    assert.equal(calls.filter((call) => call.url === "/drafts/d-1/actions/act-1").length, 1, "the check ran");
    assert.equal(calls.filter((call) => call.url === "/operations").length, 0, "the way that was picked afterwards was not turned on");
    assert.match(text(), /Turn on remote access/, "it waits for its own click");
  });
});

test("a folder the fix reports as still fixable ends in a failure the person can retry, not in a wait with no end", async () => {
  const still = ok({ paths: [{ path: "/data/parent", fixable: true }] });
  const handler = host({ "/drafts": fail("unsafe_state_path"), "/state-paths": still, "/state-paths/fix": still });
  await withScreen(handler, async ({ container, calls, settle, text }) => {
    assert.doesNotMatch(text(), /Repairing folder permissions/);
    assert.match(text(), /Couldn't change the permissions\./);
    const retry = [...container.querySelectorAll("button")].find((node) => node.textContent === "Try again")!;
    assert.ok(retry, "the person can try again");
    const fixes = () => calls.filter((call) => call.url === "/state-paths/fix").length;
    assert.equal(fixes(), 1);
    await act(async () => retry.click());
    await settle();
    assert.equal(fixes(), 2, "Try again repairs again");
  });
});

test("Choose another way is not shown when no other way can be chosen", async () => {
  await withScreen(host({ "/drafts": ok(draftWith([effectful])) }), async ({ container }) => {
    const labels = [...container.querySelectorAll("button")].map((node) => node.textContent);
    assert.ok(labels.includes("Allow"), labels.join(" | "));
    assert.ok(!labels.includes("Choose another way"), "a button that leads nowhere is not shown");
  });
});

test("the page names a way by our own words in sentences and errors, never by the dependency's label", async () => {
  const labelled = { ...provider, label: "Vendor Label X" };
  const withLabel = { ...candidate, display: { ...candidate.display, label: "Vendor Label X" } };
  for (const handler of [
    host({ "/catalog": ok({ ...catalog, providers: [labelled] }), "/drafts/d-1/review": ok({ ...review, candidate: withLabel }) }),
    host({ "/catalog": ok({ ...catalog, providers: [labelled] }), "/drafts": fail("provider_unavailable") }),
  ]) {
    await withScreen(handler, async ({ text }) => {
      assert.doesNotMatch(text(), /Vendor Label X/);
    });
  }
});

test("the lines that are true before any check sit under the address field, above its one button", async () => {
  await withScreen(host({ "/drafts": ok(draftWith([effectful], [originInput])) }), async ({ container }) => {
    const form = container.querySelector("[aria-label='Your own address']")!;
    const lines = [...form.querySelectorAll("li")];
    assert.deepEqual(lines.map((node) => node.textContent), [
      "People who open the address must sign in with your password. Apps also need your permission.",
      "DataConnect charges nothing for this. Your own domain and hosting cost whatever you pay for them.",
    ]);
    const field = form.querySelector("input")!;
    const button = form.querySelector("button")!;
    for (const line of lines) {
      assert.ok(field.compareDocumentPosition(line) & 4, "after the field");
      assert.ok(line.compareDocumentPosition(button) & 4, "before the button");
    }
  });
});
