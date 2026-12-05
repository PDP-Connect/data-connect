// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The rule for the selected way: whatever state preparing it ends in, the page shows its one action or
// the block that stops it, under the list of ways. A way selected with neither is a fault.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { requestReachability } from "./reachability-client.ts";
import { publicError } from "./reachability-errors.ts";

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
    "/host-capabilities": ok({}),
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
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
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
    assert.match(text(), /data folder path is too long for remote access\./);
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
