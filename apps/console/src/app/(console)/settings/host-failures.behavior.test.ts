// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Failures that carry a fix on the Remote access card: unsafe folder permissions,
// the background service, an address that may still be on, a stale configuration.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { requestReachability } from "./reachability-client.ts";
import { publicError } from "./reachability-errors.ts";
import { unsafeStateFolderError, libraryWayFacts } from "./real-gozar-shapes.fixture.ts";
import { publicReachabilityError } from "../../../../../../reference-implementation/server/routes/owner-reachability.ts";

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
const fail = (code: string): Result => ({ ok: false, ...publicError(code, "The server's own words with host_code") });
const SNAKE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/;

const fact = { id: "Cost", group: "cost", label: "Cost", known: true, value: "free", source: "provider", asOf: null };
const candidate = {
  providerId: "localhost-run",
  display: { label: "Tunnel service", description: "", needs: "" },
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
  label: "Tunnel service",
  reach: "internet",
  transport: "https",
  availability: { session: { state: "available", reason: "" } },
  configuration: { revision: "r1", actions: [], inputRequirements: [], values: {}, credentials: {} },
  facts: [],
  prerequisites: [],
};
const catalog = { catalogRevision: "c1", observedAt: "x", schemaVersion: 1, providers: [provider] };
const draft = { draftId: "d-1", configuration: { revision: "r2", actions: [], inputRequirements: [], values: {}, credentials: {} } };
const idleState = { routes: [], reasons: {}, starting: false, services: [] };

type Handler = (call: Call) => Result | Promise<Result>;
function host(over: Record<string, Result | Handler> = {}): Handler {
  const table: Record<string, Result | Handler> = {
    "/catalog": ok(catalog),
    "/state": ok(idleState),
    "/host-settings": ok({ known: false, reason: "unavailable" }),
    "/host-capabilities": ok({ "host.platform": { known: true, value: "linux" } }),
    "/drafts": ok(draft),
    "/drafts/d-1/commit": ok(draft.configuration),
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
  run: (screen: {
    calls: Call[];
    press: (label: RegExp) => Promise<void>;
    settle: () => Promise<void>;
    text: () => string;
    mainText: () => string;
    alerts: () => number;
    buttons: () => string[];
  }) => Promise<T>,
  technical = false,
  assistantName?: string
): Promise<T> {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
  const { RemoteAccessSetting } = await import("./remote-access-setting.tsx");
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  const calls: Call[] = [];
  const request = (async (url: string, body?: Record<string, unknown>) => {
    const call = { url, ...(body ? { body } : {}) };
    calls.push(call);
    return handler(call);
  }) as typeof requestReachability;
  const settle = () => act(async () => {});
  try {
    await act(async () => root.render(createElement(RemoteAccessSetting, { request, appVersion: "0.0.0-test", technical, assistantName })));
    await settle();
    return await run({
      calls,
      settle,
      text: () => container.textContent ?? "",
      mainText: () => {
        const copy = container.cloneNode(true) as Element;
        for (const node of copy.querySelectorAll("[data-diagnostics]")) node.remove();
        return copy.textContent ?? "";
      },
      alerts: () => container.querySelectorAll("[role=alert]").length,
      buttons: () => [...container.querySelectorAll("button")].map((node) => node.textContent ?? ""),
      press: async (label) => {
        const button = [...container.querySelectorAll("button")].find((node) => label.test(node.textContent ?? ""));
        assert.ok(button, `no button matching ${label}`);
        await act(async () => button.click());
        await settle();
        // Decision 3: acknowledge the possible disconnect before the start request is sent.
        const confirm = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Turn on remote access"] button')].find(
          (node) => node.textContent === "Continue turning on"
        );
        if (confirm) {
          await act(async () => confirm.click());
          await settle();
        }
      },
    });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
}

// ---------- folder permissions ----------

const UNSAFE_WORDS = /A DataConnect folder can be changed by other accounts on this computer\./;

test("a folder the app made is repaired on its own, with no click and no command, and the card moves on", async () => {
  let fixed = false;
  const handler = host({
    "/catalog": () => (fixed ? ok(catalog) : fail("unsafe_state_path")),
    "/state-paths": ok({ paths: [{ path: "/data", reason: "writable-by-others", fixable: true }], command: "chmod go-w -- '/data'" }),
    "/state-paths/fix": () => {
      fixed = true;
      return ok({ paths: [], command: null });
    },
  });
  await withScreen(handler, async ({ calls, mainText, text, buttons }) => {
    assert.equal(calls.filter((call) => call.url === "/state-paths/fix").length, 1, "repaired once, without a click");
    assert.doesNotMatch(text(), UNSAFE_WORDS);
    assert.doesNotMatch(text(), /chmod|Copy command|Run this command/);
    assert.ok(!buttons().includes("Fix permissions"));
    assert.match(mainText(), /Turn on remote access/, "step 2 shows without a reload");
  });
});

test("a folder the app cannot change is named on the page, with no command", async () => {
  const command = "chmod go-w -- '/home/someone'";
  const handler = host({
    "/catalog": fail("unsafe_state_path"),
    "/state-paths": ok({ paths: [{ path: "/home/someone", reason: "writable-by-others", fixable: false }], command }),
  });
  await withScreen(handler, async ({ calls, mainText, text, buttons }) => {
    assert.match(mainText(), UNSAFE_WORDS);
    assert.match(mainText(), /DataConnect can't change who can write to this folder\./);
    assert.match(mainText(), /\/home\/someone/);
    assert.doesNotMatch(text(), /chmod|Copy command|Run this command/);
    assert.ok(buttons().includes("Try again"));
    assert.ok(!calls.some((call) => call.url === "/state-paths/fix"), "nothing outside the data directory is changed");
  });
});

test("when the repair leaves a folder outside the data directory, that folder is named and no command shows", async () => {
  const command = "chmod go-w -- '/home/someone'";
  const handler = host({
    "/catalog": fail("unsafe_state_path"),
    "/state-paths": ok({
      paths: [
        { path: "/data", reason: "writable-by-others", fixable: true },
        { path: "/home/someone", reason: "writable-by-others", fixable: false },
      ],
      command,
    }),
    "/state-paths/fix": ok({ paths: [{ path: "/home/someone", reason: "writable-by-others", fixable: false }], command }),
  });
  await withScreen(handler, async ({ mainText, text, buttons }) => {
    assert.match(mainText(), /\/home\/someone/);
    assert.doesNotMatch(text(), /chmod|Copy command/);
    assert.ok(!mainText().includes("/data "));
    assert.ok(buttons().includes("Try again"));
  });
});

test("a repair that fails says so and offers Try again", async () => {
  const handler = host({
    "/catalog": fail("unsafe_state_path"),
    "/state-paths": ok({ paths: [{ path: "/data", reason: "writable-by-others", fixable: true }] }),
    "/state-paths/fix": fail("internal_error"),
  });
  await withScreen(handler, async ({ mainText, buttons }) => {
    assert.match(mainText(), /Couldn't change the permissions\./);
    assert.ok(buttons().includes("Try again"));
  });
});

// ---------- the background service ----------

test("a background service that is down says so, copies diagnostics, and shows no code outside Details", async () => {
  await withScreen(host({ "/catalog": fail("host_supervisor_unavailable") }), async ({ mainText, text, buttons }) => {
    // RAISE rule 6: one failure sentence is followed by its next step.
    assert.match(mainText(), /DataConnect's background service isn't running\./);
    assert.match(mainText(), /On the computer that hosts DataConnect, quit and reopen the desktop app\./);
    assert.doesNotMatch(mainText(), SNAKE);
    assert.ok(buttons().includes("Copy details for support"));
    assert.doesNotMatch(text(), /Code: host_supervisor_unavailable/);
    assert.doesNotMatch(text(), /Server message: The server's own words with host_code/);
  });
});

test("a path that is too long says so and copies diagnostics", async () => {
  await withScreen(host({ "/catalog": fail("host_path_too_long") }), async ({ mainText, buttons }) => {
    assert.match(mainText(), /has a path that is too long\./);
    assert.doesNotMatch(mainText(), SNAKE);
    assert.ok(buttons().includes("Copy details for support"));
  });
});

// ---------- errors clear ----------

test("a failed load, then a successful one, leaves no error on screen", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let loads = 0;
  const handler = host({ "/catalog": () => (++loads === 1 ? fail("host_supervisor_unavailable") : ok(catalog)) });
  await withScreen(handler, async ({ mainText, alerts, settle }) => {
    assert.equal(alerts(), 1);
    await act(async () => t.mock.timers.tick(3000));
    await settle();
    assert.equal(alerts(), 0);
    assert.match(mainText(), /Turn on remote access/);
  });
});

test("a failed state read shows its words and clears when the next read succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let reads = 0;
  const handler = host({ "/state": () => (++reads === 1 ? fail("host_runtime_unavailable") : ok(idleState)) });
  await withScreen(handler, async ({ alerts, settle }) => {
    assert.equal(alerts(), 1);
    await act(async () => t.mock.timers.tick(3000));
    await settle();
    assert.equal(alerts(), 0);
  });
});

// ---------- stale configuration ----------

test("a stale configuration retries once on its own, then shows the error and stays Off", async () => {
  let approvals = 0;
  const handler = host({
    "/operations": () => {
      approvals += 1;
      return fail("configuration_stale");
    },
  });
  await withScreen(handler, async ({ press, mainText, buttons }) => {
    await press(/^Turn on remote access$/);
    assert.equal(approvals, 2, "one retry, no more");
    // RAISE rule 6: the failure sentence and retry action stay distinct.
    assert.match(mainText(), /Something changed while we were connecting\./);
    assert.ok(buttons().includes("Try again"));
    assert.doesNotMatch(mainText(), SNAKE);
    assert.ok(buttons().includes("Try again"));
    assert.ok(buttons().includes("Turn on remote access"), "still Off with step 2 ready");
  });
});

test("a stale configuration that clears on the retry turns on without an error", async () => {
  let approvals = 0;
  const handler = host({
    "/operations": () => (++approvals === 1 ? fail("configuration_stale") : ok({ operationId: "op-1" })),
  });
  await withScreen(handler, async ({ press, mainText }) => {
    await press(/^Turn on remote access$/);
    assert.equal(approvals, 2);
    assert.doesNotMatch(mainText(), /Something changed/);
  });
});

// ---------- an address that may still be on ----------

const unknownLive = {
  ...idleState,
  operations: [{ operationId: "op-1", kind: "start", stage: "unknown-possibly-live", failureCode: null, handle: null, recovery: null }],
};
const unconfirmed = { cleanup: { state: "unconfirmed" } };

test("an address that may still be on offers Turn off, and stays Needs your action until cleanup is confirmed", async () => {
  const handler = host({ "/state": ok(unknownLive), "/operations/op-1/reconcile": ok(unconfirmed) });
  await withScreen(handler, async ({ calls, press, mainText, buttons }) => {
    assert.match(mainText(), /We lost track of the address\. It may still be on\./);
    assert.ok(buttons().includes("Turn off"));
    await press(/^Turn off$/);
    assert.deepEqual(calls.filter((call) => call.url === "/operations/op-1/reconcile").map((call) => call.body?.action), ["stop"]);
    assert.match(mainText(), /Couldn't confirm remote access is off\. This address may still work\./);
    assert.ok(buttons().includes("Check and turn off"));
    assert.doesNotMatch(mainText(), /Off · Only this computer/);
  });
});

test("an unconfirmed cleanup with no listed routes stays possibly live", async () => {
  const handler = host({
    "/state": ok({ ...idleState, lifecycle: { cleanup: "unconfirmed", handle: { id: "route-1" } } }),
  });
  await withScreen(handler, async ({ mainText }) => {
    assert.match(mainText(), /DataConnect couldn't confirm that your address closed\./);
    assert.match(mainText(), /Unknown, possibly live/);
    assert.doesNotMatch(mainText(), /Only this computer can open/);
  });
});

test("a confirmed cleanup returns to Off", async () => {
  let confirmed = false;
  const handler = host({
    "/state": () => ok(confirmed ? idleState : unknownLive),
    "/operations/op-1/reconcile": () => {
      confirmed = true;
      return ok({ cleanup: { state: "confirmed" } });
    },
  });
  await withScreen(handler, async ({ press, mainText }) => {
    await press(/^Turn off$/);
    assert.match(mainText(), /Turn on remote access/);
    assert.doesNotMatch(mainText(), /We lost track/);
  });
});

// The error the real host throws, through the server's own mapping, reaches the card as the fix.
test("the real host's unsafe-folder error becomes the permissions card, repaired on its own", async () => {
  const code = publicReachabilityError(unsafeStateFolderError).code;
  assert.equal(code, "unsafe_state_path");
  const handler = host({
    "/catalog": fail(code),
    "/state-paths": ok({ paths: [{ path: "/data", reason: "writable-by-others", fixable: true }], command: null }),
    "/state-paths/fix": fail("internal_error"),
  });
  await withScreen(handler, async ({ calls, mainText }) => {
    assert.match(mainText(), UNSAFE_WORDS);
    assert.doesNotMatch(mainText(), /setup required|A step is needed/);
    assert.ok(calls.some((call) => call.url === "/state-paths/fix"), "the app tried the repair itself");
  });
});

const headlessHostSettings = ok({ known: false, reason: "host-supervisor-unavailable" });

test("a fresh server reports that it has no remote address and offers setup", async () => {
  const handler = host({ "/host-settings": headlessHostSettings, "/state": ok({
    ...idleState,
    journalScan: "ok",
    journalUnreadable: 0,
    hasAddressHistory: false,
    lifecycle: { cleanup: "none", handle: null, phase: "inactive" },
    operations: [],
    operationsAvailable: true,
  }) });
  await withScreen(handler, async ({ mainText, buttons }) => {
    assert.match(mainText(), /This server has no address yet\./);
    assert.match(mainText(), /Choose whether to use DataConnect from your phone or with an app\./);
    assert.doesNotMatch(mainText(), /earlier address|already changing|possibly live/i);
    assert.ok(!buttons().includes("Check earlier addresses"));
  });
});

test("the next step uses the name of the selected assistant", async () => {
  await withScreen(host(), async ({ mainText }) => {
    assert.match(mainText(), /Choose whether to use DataConnect from your phone or with Claude\./);
  }, false, "Claude");
});

test("an empty journal during startup checking does not imply an earlier address", async () => {
  await withScreen(host({ "/host-settings": headlessHostSettings, "/state": ok({
    ...idleState,
    hasAddressHistory: false,
    recovery: { pending: true, blockedBy: null, actions: [] },
  }) }), async ({ calls, mainText }) => {
    assert.doesNotMatch(mainText(), /earlier address|possibly live/i);
    assert.match(mainText(), /This server has no address yet\./);
    assert.ok(!calls.some((call) => call.url === "/drafts"));
  });
});

test("a fresh server with a timed-out startup check runs that check itself, then sets up", async () => {
  let checked = false;
  await withScreen(host({
    "/host-settings": headlessHostSettings,
    "/state": () => ok({
      ...idleState,
      hasAddressHistory: false,
      lifecycle: checked ? undefined : { cleanup: "unconfirmed", handle: null, reason: "unknown-possibly-live" },
      recovery: checked ? undefined : { pending: false, blockedBy: "recovery_timed_out", actions: ["check"] },
    }),
    "/drafts/d-1/commit": () => checked ? ok(draft.configuration) : fail("configuration_in_use"),
    "/recovery/check": () => { checked = true; return ok({ closed: 0, failed: 0, reproved: 0 }); },
  }), async ({ calls, mainText, buttons, settle }) => {
    await settle();
    assert.doesNotMatch(mainText(), /already changing|earlier address|possibly live|couldn't confirm that your address closed/i);
    assert.match(mainText(), /This server has no address yet\./);
    assert.ok(!buttons().includes("Check remote access"), "nothing to press");
    assert.equal(calls.filter((call) => call.url === "/recovery/check").length, 1);
    assert.ok(calls.some((call) => call.url === "/drafts/d-1/commit"));
  });
});

test("an install where no address was ever set up reads Off and the way to turn it on, with no check history", async () => {
  await withScreen(host({
    "/state": ok({
      ...idleState,
      journalScan: "ok",
      journalUnreadable: 0,
      hasAddressHistory: false,
      recovery: { pending: false, blockedBy: "recovery_timed_out", actions: ["check"] },
    }),
    "/catalog": ok({ ...catalog, providers: [{ ...provider, detection: { checkedAt: "2026-12-08T19:15:00.000Z", fresh: false, refreshing: false } }] }),
    "/recovery/check": ok({ closed: 0, failed: 0, reproved: 0 }),
  }), async ({ mainText, buttons, calls, settle }) => {
    await settle();
    const text = mainText();
    assert.match(text, /\bOff\b/);
    assert.match(text, /Choose whether to use DataConnect from your phone or with an app\./);
    assert.doesNotMatch(text, /Checked at|Not checked yet|before the restart|Check again before setting up|took too long/);
    assert.ok(!buttons().includes("Check remote access") && !buttons().includes("Check earlier addresses"));
    assert.equal(calls.filter((call) => call.url === "/recovery/check").length, 1, "the page ran the check itself, once");
  });
});

test("an unsafe folder on a headless server says where to look when the folder cannot be read", async () => {
  await withScreen(host({
    "/catalog": fail("unsafe_state_path"),
    "/host-settings": headlessHostSettings,
    "/state": ok({
      ...idleState,
      hasAddressHistory: false,
      recovery: { pending: false, blockedBy: "recovery_timed_out", actions: ["check"] },
    }),
    "/state-paths": fail("host_runtime_unavailable"),
  }), async ({ mainText, buttons }) => {
    assert.match(mainText(), UNSAFE_WORDS);
    assert.match(mainText(), /Check the DataConnect data folder and the folders above it/);
    assert.ok(!buttons().includes("Fix permissions"));
    assert.ok(!buttons().includes("Check remote access"));
    assert.ok(buttons().includes("Try again"));
  });
});

test("boot listing timeout with address history shows possibly live and offers a recovery check", async () => {
  let checked = false;
  await withScreen(host({
    "/state": () => ok({ ...idleState, hasAddressHistory: true, recovery: { pending: false, blockedBy: checked ? null : "recovery_timed_out", actions: checked ? [] : ["check"] } }),
    "/recovery/check": () => { checked = true; return ok({ closed: 0, failed: 0, reproved: 0 }); },
  }), async ({ mainText, press, calls }) => {
    assert.match(mainText(), /Unknown, possibly live/);
    assert.doesNotMatch(mainText(), /Only this computer can open/);
    await press(/^Check earlier addresses$/);
    assert.ok(calls.some(call => call.url === "/recovery/check" && call.body));
    assert.doesNotMatch(mainText(), /Unknown, possibly live/);
  });
});

test("an unrelated unconfirmed cleanup does not hide the earlier-address warning", async () => {
  const handler = host({
    "/state": ok({
      ...idleState,
      lifecycle: { cleanup: "unconfirmed", handle: { id: "route-1" } },
      hasAddressHistory: true,
      recovery: { pending: false, blockedBy: "recovery_timed_out", actions: ["check"] },
    }),
  });
  await withScreen(handler, async ({ mainText }) => {
    assert.match(mainText(), /DataConnect couldn't confirm that your address closed\./);
    assert.match(mainText(), /An earlier address may still work\. Check remote access before starting another route\./);
  });
});

test("a failed earlier-address check shows the page's error and the button works again", async () => {
  const handler = host({
    "/state": ok({ ...idleState, hasAddressHistory: true, recovery: { pending: false, blockedBy: "recovery_timed_out", actions: ["check"] } }),
    "/recovery/check": fail("service_unavailable"),
  });
  await withScreen(handler, async ({ press, alerts, buttons, settle }) => {
    await press(/^Check earlier addresses$/);
    await settle();
    assert.ok(alerts() > 0, "the failure is shown, not dropped");
    assert.ok(buttons().includes("Check earlier addresses"));
  });
});

test("the earlier-address check cannot be sent twice while it is pending", async () => {
  let release: (value: Result) => void = () => {};
  const pending = new Promise<Result>((resolve) => { release = resolve; });
  const handler = host({
    "/state": ok({ ...idleState, hasAddressHistory: true, recovery: { pending: false, blockedBy: "recovery_timed_out", actions: ["check"] } }),
    "/recovery/check": () => pending,
  });
  await withScreen(handler, async ({ press, calls, settle }) => {
    await press(/^Check earlier addresses$/);
    await press(/^Check earlier addresses$/).catch(() => {});
    assert.equal(calls.filter((call) => call.url === "/recovery/check").length, 1);
    release(ok({ closed: 0, failed: 0, reproved: 0 }));
    await settle();
  });
});

test("a headless host without desktop controls does not claim its service is down or local-only", async () => {
  await withScreen(host({
    "/host-settings": ok({ known: false, reason: "host-supervisor-unavailable" }),
    "/state": ok({ ...idleState, lifecycle: { confinement: { known: true, value: false }, cleanup: "none", stopRequested: false } }),
  }), async ({ mainText }) => {
    assert.doesNotMatch(mainText(), /background service isn't running/);
    assert.doesNotMatch(mainText(), /Only this computer can open/);
    assert.match(mainText(), /Turn on/);
  });
});

const earlierConfiguration = (unaddressable = false) => ({
  known: false, reason: "configuration_migration_required",
  migration: { reason: "inflight", candidates: [{ fromRegistryId: "earlier-registry", draftIds: ["earlier-draft"], unaddressableSetupOperations: unaddressable ? 1 : 0 }],
    ...(unaddressable ? { recovery: { available: false, reason: "unaddressable_setup_operations" } } : {}) },
});

test("earlier draft card requires confirmation for the exact draft and refreshes after discard", async () => {
  let discarded = false;
  await withScreen(host({
    "/catalog": () => ok({ ...catalog, providers: [{ ...provider, configuration: discarded ? provider.configuration : earlierConfiguration() }] }),
    "/providers/localhost-run/earlier-drafts/earlier-draft/discard": ({ body }) => {
      assert.deepEqual(body, { fromRegistryId: "earlier-registry" });
      discarded = true;
      return ok({ discarded: true });
    },
  }), async ({ mainText, calls, press }) => {
    assert.match(mainText(), /Earlier setup needs attention/);
    assert.match(mainText(), /Temporary address/);
    assert.match(mainText(), /earlier-draft/);
    await press(/^Discard draft earlier-draft$/);
    assert.equal(calls.some(call => call.url.endsWith("/discard")), false);
    await press(/^Cancel$/);
    assert.equal(discarded, false);
    await press(/^Discard draft earlier-draft$/);
    await press(/^Confirm discard$/);
    assert.equal(discarded, true);
    assert.doesNotMatch(mainText(), /Earlier setup needs attention/);
  });
});

test("unaddressable earlier journals offer no misleading recovery action", async () => {
  await withScreen(host({
    "/catalog": ok({ ...catalog, providers: [{ ...provider, configuration: earlierConfiguration(true) }] }),
  }), async ({ mainText, buttons }) => {
    assert.match(mainText(), /Earlier setup needs attention/);
    assert.match(mainText(), /No supported recovery action/i);
    assert.equal(buttons().some(label => /discard|cancel|finish|wait/i.test(label)), false);
  });
});

test("a blocked provider does not prevent preparing a clean provider", async () => {
  await withScreen(host({
    "/catalog": ok({ ...catalog, providers: [
      { ...provider, configuration: earlierConfiguration() },
      { ...provider, providerId: "tunnl-gg", label: "Clean service" },
    ] }),
  }), async ({ calls }) => {
    assert.equal(document.querySelectorAll('section[aria-label$="Earlier setup needs attention"]').length, 1);
    const drafts = calls.filter(call => call.url === "/drafts");
    assert.ok(drafts.length > 0);
    assert.ok(drafts.every(call => call.body?.providerId === "tunnl-gg"));
  });
});

test("Settings technical details name the folder too, and show no command", async () => {
  const command = "chmod go-w -- '/home/someone'";
  await withScreen(host({
    "/catalog": fail("unsafe_state_path"),
    "/state-paths": ok({ paths: [{ path: "/home/someone", fixable: false }], command }),
  }), async ({ text, buttons, calls }) => {
    assert.match(text(), /\/home\/someone/);
    assert.ok(!text().includes(command));
    assert.ok(!buttons().includes("Copy command"));
    assert.ok(!calls.some(call => call.url === "/state-paths/fix"));
  }, true);
});
