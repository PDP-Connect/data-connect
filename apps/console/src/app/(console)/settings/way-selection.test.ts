// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Which way is being prepared: it stays put across catalog polls, a change of
// way stops the old preparation, a change in flight locks the radios, and a
// Funnel setup blocked on an administrator demotes that way.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { recommendedWay, wayRow, wayUnusable } from "./choose-way.ts";
import { knownFalseConditions } from "./known-false-conditions.ts";
import { ConsentDisclosures, ConsentFacts } from "./reachability-consent.tsx";
import type { requestReachability } from "./reachability-client.ts";
import { publicError } from "./reachability-errors.ts";
import { projectCatalogFixture, libraryWayFacts } from "./real-gozar-shapes.fixture.ts";

mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { canOpenOwnerPasswordWindowAction: async () => true, requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module(new URL("./reachability-client.ts", import.meta.url).href, {
  namedExports: {
    requestReachability: async () => {
      throw new Error("Use the test transport");
    },
  },
});

type Result = Awaited<ReturnType<typeof requestReachability>>;
type Call = { url: string; body?: Record<string, unknown>; signal?: AbortSignal };
type Handler = (call: Call) => Result | Promise<Result>;
const ok = (data: unknown): Result => ({ ok: true, data });
const fail = (code: string): Result => ({ ok: false, ...publicError(code, "server words") });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const stable = { addressStability: { known: true, value: "stable" } };
const available = { reason: "admitted", state: "available" };
// "present" here is a prerequisite the host observed with a version: positive evidence. The real catalog shape is in real-gozar-shapes.fixture.ts.
const prerequisite = (id: string, state: string) => ({ id, label: id, observedAt: "x", remedy: null, state, version: state === "present" ? { known: true, value: "1.80.0" } : { known: false, reason: "n" } });
const way = (providerId: string, over: Record<string, unknown> = {}) => ({
  providerId,
  ...libraryWayFacts(providerId),
  label: `Label ${providerId}`,
  reach: providerId === "lan" ? "lan" : "internet",
  transport: "https",
  availability: { session: available, durable: available },
  configuration: { revision: "r1", actions: [], inputRequirements: [], values: {}, credentials: {} },
  facts: [],
  prerequisites: [],
  ...over,
});
const ids = ["localhost-run", "tailscale-funnel", "cloudflare-named", "tailscale-private", "lan"];
const catalogWith = (setup: string | null) => ({
  catalogRevision: "c1",
  observedAt: "x",
  schemaVersion: 1,
  providers: ids.map((id) =>
    id.startsWith("tailscale-") && setup ? way(id, { prerequisites: [prerequisite("local-setup", setup)] }) : way(id)
  ),
});
// Without a Tailscale prerequisite at all, the temporary address is recommended.
const noTailscale = catalogWith("missing");
const tailscaleReady = catalogWith("present");
const tailscaleUnknown = catalogWith("unknown");

const configuration = (actions: unknown[] = []) => ({ revision: "r2", actions, inputRequirements: [], values: {}, credentials: {} });
const draftOf = (providerId: string, actions: unknown[] = []) => ({ draftId: `d-${providerId}`, configuration: configuration(actions) });
const action = (over: Record<string, unknown> = {}) => ({
  id: "act-1",
  kind: "gozar-runs",
  label: "Check the SSH client",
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
const signIn = action({ kind: "open-url", step: { actor: "owner", permission: { id: "p", label: "p" }, verification: "provider", purpose: "authorize" } });
const candidate = (providerId: string) => ({
  providerId,
  display: { label: providerId, description: "", needs: "" },
  consentFactsDigest: "d",
  expiresAt: "2999-01-01T00:00:00.000Z",
  eligible: true,
  facts: [],
  consent: {
    consentFactsDigest: "d",
    scope: { kind: "route", query: { target: "127.0.0.1:1", expectedOrigin: null, usage: { kind: "session", lifetimeMs: 3_600_000 } } },
    facts: [],
    disclosures: { traffic: { providerCanReadPayload: true }, cost: { kind: "free", summary: "Free" }, address: { stability: "ephemeral" } },
  },
});
const idleState = { routes: [], reasons: {}, starting: false, services: [] };

/** A host that answers every call; `over` replaces answers by path. */
function host(catalog: () => unknown, over: Record<string, Handler> = {}): Handler {
  return (call) => {
    const path = call.url.split("?")[0]!;
    if (over[path]) return over[path]!(call);
    if (path === "/catalog") return ok(catalog());
    if (path === "/state") return ok(idleState);
    if (path === "/host-settings") return ok({ known: false, reason: "unavailable" });
    if (path === "/host-capabilities") return ok({ "host.platform": { known: true, value: "linux" } });
    if (path === "/drafts") return ok(draftOf(String(call.body?.providerId)));
    if (path.endsWith("/commit")) return ok(configuration());
    if (path.endsWith("/review")) {
      const providerId = path.split("/")[2]!.slice(2);
      return ok({ id: `rev-${providerId}`, kind: "route", candidate: candidate(providerId) });
    }
    return fail("route_not_found");
  };
}

async function withScreen<T>(
  handler: Handler,
  run: (screen: {
    calls: Call[];
    container: Element;
    press: (label: RegExp) => Promise<void>;
    pickRadio: (label: RegExp) => Promise<void>;
    text: () => string;
    settle: () => Promise<void>;
  }) => Promise<T>,
  // The page opens on the temporary address. A test about another way starts by choosing it, as a person would.
  startOn?: RegExp,
  props: Record<string, unknown> = {},
  // What the browser held before the page opened (a tab that reloaded).
  seed?: (window: Window) => void
): Promise<T> {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  seed?.(dom.window as unknown as Window);
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
  const { RemoteAccessSetting } = await import("./remote-access-setting.tsx");
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  const calls: Call[] = [];
  const request = (async (url: string, body?: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
    const call = { url, ...(body ? { body } : {}), ...(options?.signal ? { signal: options.signal } : {}) };
    calls.push(call);
    return handler(call);
  }) as typeof requestReachability;
  const settle = () => act(async () => {});
  try {
    await act(async () => root.render(createElement(RemoteAccessSetting, { request, appVersion: "0.0.0-test", ...props })));
    await settle();
    if (startOn) {
      const radio = [...container.querySelectorAll("label")].find((node) => startOn.test(node.textContent ?? ""))?.querySelector("input");
      assert.ok(radio, `no radio matching ${startOn}`);
      await act(async () => radio.click());
      await settle();
    }
    return await run({
      calls,
      container,
      settle,
      text: () => container.textContent ?? "",
      press: async (label) => {
        const button = [...container.querySelectorAll("button")].find((node) => label.test(node.textContent ?? ""));
        assert.ok(button, `no button matching ${label}`);
        await act(async () => button.click());
        await settle();
        if (label.source === "^Turn on remote access$") {
          const confirm = [...container.querySelectorAll("button")].find((node) => node.textContent === "Continue turning on");
          assert.ok(confirm, "turn on waits for its disconnect confirmation");
          await act(async () => confirm.click());
          await settle();
        }
      },
      pickRadio: async (label) => {
        const radio = [...container.querySelectorAll("label, section[aria-label='Choose a way']")]
          .find((node) => label.test(node.textContent ?? ""))
          ?.querySelector("input");
        assert.ok(radio, `no radio matching ${label}`);
        await act(async () => radio.click());
        await settle();
      },
    });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
}

const draftsFor = (calls: Call[]) => calls.filter((call) => call.url === "/drafts").map((call) => call.body?.providerId);
const positiveFor = (calls: Call[], providerId: string) =>
  calls
    .filter((call) => call.url.startsWith(`/drafts/d-${providerId}/`) || call.url.startsWith("/setups"))
    .filter((call) => /\/(actions|commit|review)\b|^\/setups/.test(call.url) && (call.url.startsWith("/setups") ? call.body?.providerId === providerId : true))
    .map((call) => call.url);

// ---------- defect 1: polls do not switch the way ----------

test("catalog polls do not switch the way being prepared", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let catalog: unknown = tailscaleReady;
  const slow = deferred<Result>();
  const handler = host(() => catalog, {
    "/drafts": (call) => (call.body?.providerId === "tailscale-funnel" ? slow.promise : ok(draftOf(String(call.body?.providerId)))),
  });
  await withScreen(handler, async ({ calls, container, settle, text }) => {
    assert.deepEqual(draftsFor(calls), ["localhost-run", "tailscale-funnel"]);
    for (const next of [tailscaleUnknown, tailscaleReady, tailscaleUnknown, tailscaleReady]) {
      catalog = next;
      await act(async () => t.mock.timers.tick(3000));
      await settle();
    }
    await act(async () => slow.resolve(ok(draftOf("tailscale-funnel"))));
    await settle();
    assert.deepEqual(draftsFor(calls), ["localhost-run", "tailscale-funnel"], "one preparation for each way chosen");
    assert.deepEqual(
      calls.filter((call) => call.url.endsWith("/review")).map((call) => call.url),
      ["/drafts/d-localhost-run/review", "/drafts/d-tailscale-funnel/review"]
    );
    assert.match(text(), /Turn on remote access/);
    assert.match(container.querySelector("[aria-label='Choose a way'] input:checked")!.closest("label")!.textContent!, /Tailscale/);
  }, /Tailscale · public address/);
});

test("a selected way that becomes unusable stays selected, blocked with its reason, and the page does not switch", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let catalog: unknown = tailscaleReady;
  await withScreen(host(() => catalog), async ({ calls, container, settle, text }) => {
    assert.deepEqual(draftsFor(calls), ["localhost-run", "tailscale-funnel"]);
    catalog = noTailscale;
    await act(async () => t.mock.timers.tick(3000));
    await settle();
    assert.deepEqual(draftsFor(calls), ["localhost-run", "tailscale-funnel"], "no other way is prepared for the person");
    const checked = container.querySelector("[aria-label='Choose a way'] input:checked");
    assert.match(checked!.closest("label")!.textContent!, /Tailscale · public address/, "the selection is kept");
    const alerts = [...container.querySelectorAll("[role=alert]")].map((node) => node.textContent ?? "");
    assert.ok(alerts.some((alert) => /Tailscale · public address can't be used now\./.test(alert) && /Needs the Tailscale app, signed in\./.test(alert)), alerts.join(" | "));
    assert.doesNotMatch(text(), /instead/);
    assert.doesNotMatch(text(), /Turn on remote access/, "nothing can be turned on while the selected way is blocked");
  }, /Tailscale · public address/);
});

test("a selected way whose provider has left the catalog stays selected and blocked", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let catalog: unknown = tailscaleReady;
  await withScreen(host(() => catalog), async ({ calls, container, settle }) => {
    catalog = { ...noTailscale, providers: [way("localhost-run")] };
    await act(async () => t.mock.timers.tick(3000));
    await settle();
    assert.deepEqual(draftsFor(calls), ["localhost-run", "tailscale-funnel"]);
    const alerts = [...container.querySelectorAll("[role=alert]")].map((node) => node.textContent ?? "");
    assert.ok(alerts.some((alert) => /The way you chose can't be used now\.\s*This computer no longer offers it\./.test(alert)), alerts.join(" | "));
    assert.equal(container.querySelectorAll("[aria-label='Choose a way'] input:checked").length, 0, "the row is gone, so nothing else is checked for the person");
  }, /Tailscale · public address/);
});

// ---------- defect 2: switching ways stops the old preparation ----------

test("choosing another way while the old draft is pending sends nothing further for the old way", async () => {
  for (const [name, actions] of [
    ["a sign-in step", [signIn]],
    ["no action", []],
    ["an action without effects", [action({ effects: { writes: [], networkOrigins: [], requiresPrivilege: false, restartRequired: false } })]],
  ] as const) {
    const slow = deferred<Result>();
    const handler = host(() => tailscaleReady, {
      "/drafts": (call) => (call.body?.providerId === "tailscale-funnel" ? slow.promise : ok(draftOf(String(call.body?.providerId)))),
    });
    await withScreen(handler, async ({ calls, container,  pickRadio, settle }) => {
      assert.ok(container.querySelector("[aria-label='Choose a way']"));
      await pickRadio(/^\s*Cloudflare/);
      await act(async () => slow.resolve(ok(draftOf("tailscale-funnel", [...actions]))));
      await settle();
      assert.deepEqual(positiveFor(calls, "tailscale-funnel"), [], name);
      assert.ok(draftsFor(calls).includes("cloudflare-named"), `${name}: the chosen way is prepared`);
    });
  }
});

// ---------- a setup request already sent is reconciled by its id ----------

const cloudflareSignIn = (call: Call) => ok(draftOf(String(call.body?.providerId), call.body?.providerId === "cloudflare-named" ? [signIn] : []));
const setupStarted = (operationId: string, created = true, attemptId?: unknown) => ok({ created, entry: { setup: { operationId, ...(attemptId ? { attemptId } : {}) } }, view: {} });
const cancelsOf = (calls: Call[]) => calls.filter((call) => /^\/setup-operations\/.+\/cancel$/.test(call.url));
const pause = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

test("a setup reply that arrives after the deadline and after another way was chosen is cancelled through the attempt's abandon and changes nothing", async () => {
  const slow = deferred<Result>();
  let attemptId: unknown;
  const handler = host(() => tailscaleReady, {
    "/drafts": cloudflareSignIn,
    "/setups": (call) => {
      attemptId = call.body?.attemptId;
      return slow.promise;
    },
    "/setups/abandon": () => ok({ abandoned: true, cancelled: true }),
  });
  await withScreen(
    handler,
    async ({ calls, container, pickRadio, settle, text }) => {
      assert.equal(calls.filter((call) => call.url === "/setups").length, 1, "the setup was sent");
      await pause(120);
      assert.match(text(), /taking longer than it should/i, "the deadline ended the attempt");
      assert.ok(calls.find((call) => call.url === "/setups")!.signal?.aborted, "the request was told to stop waiting");
      assert.deepEqual(abandonsOf(calls), [], "the way is still on screen, so the host's one setup is left to resume");
      await pickRadio(/Temporary address/);
      const statesBefore = calls.filter((call) => call.url === "/state").length;
      await act(async () => slow.resolve(setupStarted("op-late", true, attemptId)));
      await settle();
      assert.deepEqual(
        abandonsOf(calls).map((call) => call.body),
        [{ providerId: "cloudflare-named", attemptId }],
        "the host is told to abandon the attempt, which cancels the setup it created"
      );
      assert.deepEqual(cancelsOf(calls), [], "the page does not cancel by operation id itself");
      assert.equal(calls.filter((call) => call.url === "/state").length, statesBefore, "the late reply read and applied no state");
      assert.ok(container.querySelector("[aria-label='Choose a way'] input:checked"));
    },
    /^\s*Cloudflare/,
    { prepareDeadlineMs: 60 }
  );
});

test("a setup reply the host had already returned is left alone: it was not created by the old attempt", async () => {
  const slow = deferred<Result>();
  const handler = host(() => tailscaleReady, { "/drafts": cloudflareSignIn, "/setups": () => slow.promise });
  await withScreen(
    handler,
    async ({ calls, pickRadio, settle }) => {
      await pickRadio(/Temporary address/);
      await act(async () => slow.resolve(setupStarted("op-existing", false)));
      await settle();
      assert.deepEqual(cancelsOf(calls), []);
    },
    /^\s*Cloudflare/
  );
});

const abandonsOf = (calls: Call[]) => calls.filter((call) => call.url === "/setups/abandon");

test("choosing another way while a setup request is in flight tells the host to abandon that attempt, and reads no state to find it", async () => {
  let attemptId: unknown;
  const handler = host(() => tailscaleReady, {
    "/drafts": cloudflareSignIn,
    // The host may hold the request without having reserved it yet: the wait is cut and the page never reads the reply.
    "/setups": (call) => {
      attemptId = call.body?.attemptId;
      return new Promise<Result>((resolve) => call.signal?.addEventListener("abort", () => resolve(fail("reachability_unavailable"))));
    },
    "/setups/abandon": () => ok({ abandoned: true, cancelled: false }),
  });
  await withScreen(
    handler,
    async ({ calls, pickRadio, settle }) => {
      assert.equal(calls.filter((call) => call.url === "/setups").length, 1);
      assert.deepEqual(abandonsOf(calls), [], "the way is still on screen: nothing is abandoned");
      await pickRadio(/Temporary address/);
      await settle();
      assert.ok(calls.find((call) => call.url === "/setups")!.signal?.aborted, "the old request was told to stop waiting");
      assert.equal(typeof attemptId, "string");
      assert.deepEqual(
        abandonsOf(calls).map((call) => call.body),
        [{ providerId: "cloudflare-named", attemptId }],
        "the host is told which attempt to abandon"
      );
      assert.deepEqual(cancelsOf(calls), [], "the host cancels what it reserved; the page cancels nothing by guessing");
    },
    /^\s*Cloudflare/
  );
});

const pendingKey = "pdpp.pending-setup-abandons";
const pendingIn = (window: Window): unknown => JSON.parse(window.sessionStorage.getItem(pendingKey) ?? "[]");
const noWait = { abandonWait: async () => {} };

test("an abandon the host does not acknowledge stays pending and is shown with a retry, and the retry settles it", async () => {
  let abandonOk = false;
  let attemptId: unknown;
  const handler = host(() => tailscaleReady, {
    "/drafts": cloudflareSignIn,
    "/setups": (call) => {
      attemptId = call.body?.attemptId;
      return new Promise<Result>((resolve) => call.signal?.addEventListener("abort", () => resolve(fail("reachability_unavailable"))));
    },
    "/setups/abandon": () => (abandonOk ? ok({ abandoned: true, cancelled: false }) : fail("reachability_unavailable")),
  });
  await withScreen(
    handler,
    async ({ calls, container, pickRadio, settle, text }) => {
      await pickRadio(/Temporary address/);
      await settle();
      assert.equal(abandonsOf(calls).length, 4, "tried again with a wait between tries, then stopped");
      assert.match(text(), /DataConnect could not confirm the setup was cancelled\./);
      const view = container.ownerDocument.defaultView as unknown as Window;
      assert.deepEqual(pendingIn(view), [{ providerId: "cloudflare-named", attemptId }], "kept where a reload finds it");
      abandonOk = true;
      const before = abandonsOf(calls).length;
      const retry = [...container.querySelectorAll("section[aria-label='Setup not confirmed cancelled'] button")].find((node) => node.textContent === "Try again");
      assert.ok(retry, "the notice has a retry");
      await act(async () => (retry as HTMLButtonElement).click());
      await settle();
      assert.equal(abandonsOf(calls).length, before + 1);
      assert.doesNotMatch(text(), /could not confirm the setup was cancelled/);
      assert.deepEqual(pendingIn(view), [], "forgotten once the host acknowledged");
    },
    /^\s*Cloudflare/,
    noWait
  );
});

test("a setup the host confirmed whose cancel is not acknowledged stays pending and is shown with a retry", async () => {
  let answered = false;
  let attemptId: unknown;
  const handler = host(() => tailscaleReady, {
    "/drafts": cloudflareSignIn,
    "/setups": (call) => {
      answered = true;
      attemptId = call.body?.attemptId;
      return setupStarted("op-confirmed", true, attemptId);
    },
    "/state": (call) => {
      if (!answered || !call.signal) return ok(idleState);
      return new Promise<Result>((resolve) => call.signal?.addEventListener("abort", () => resolve(fail("reachability_unavailable"))));
    },
    "/setups/abandon": () => fail("reachability_unavailable"),
  });
  await withScreen(
    handler,
    async ({ calls, container, pickRadio, settle, text }) => {
      await settle();
      await pickRadio(/Temporary address/);
      await settle();
      assert.equal(abandonsOf(calls).length, 4, "the same tries as for a reply that was never read");
      assert.match(text(), /DataConnect could not confirm the setup was cancelled\./);
      const view = container.ownerDocument.defaultView as unknown as Window;
      assert.deepEqual(pendingIn(view), [{ providerId: "cloudflare-named", attemptId }]);
    },
    /^\s*Cloudflare/,
    noWait
  );
});

test("a tab that reloads with an abandon still pending sends it again, and says so while the host cannot be reached", async () => {
  let reachable = false;
  const handler = host(() => tailscaleReady, { "/setups/abandon": () => (reachable ? ok({ abandoned: true, cancelled: true }) : fail("reachability_unavailable")) });
  const entry = { providerId: "cloudflare-named", attemptId: "earlier-attempt" };
  const seed = (window: Window) => window.sessionStorage.setItem(pendingKey, JSON.stringify([entry]));
  await withScreen(
    handler,
    async ({ calls, text }) => {
      assert.deepEqual(abandonsOf(calls).map((call) => call.body), [entry, entry, entry, entry]);
      assert.match(text(), /could not confirm the setup was cancelled/);
    },
    undefined,
    noWait,
    seed
  );
  reachable = true;
  await withScreen(
    handler,
    async ({ calls, container, text }) => {
      assert.deepEqual(abandonsOf(calls).map((call) => call.body), [entry]);
      assert.doesNotMatch(text(), /could not confirm the setup was cancelled/);
      assert.deepEqual(pendingIn(container.ownerDocument.defaultView as unknown as Window), []);
    },
    undefined,
    noWait,
    seed
  );
});

test("a setup another tab started is never cancelled by this page, whatever its own request did", async () => {
  // This page's request was refused or its wait cut, and the host's setup belongs to another tab: the page cancels nothing itself.
  const handler = host(() => tailscaleReady, {
    "/drafts": cloudflareSignIn,
    "/setups": (call) => new Promise<Result>((resolve) => call.signal?.addEventListener("abort", () => resolve(fail("reachability_unavailable")))),
    "/setups/abandon": () => ok({ abandoned: true, cancelled: false }),
    "/setup-operations/op-other-tab/cancel": () => ok({ state: "cancelled" }),
  });
  await withScreen(
    handler,
    async ({ calls, pickRadio, settle }) => {
      await pickRadio(/Temporary address/);
      await settle();
      assert.ok(calls.find((call) => call.url === "/setups")!.signal?.aborted);
      assert.equal(abandonsOf(calls).length, 1);
      assert.deepEqual(cancelsOf(calls), [], "another tab's setup stays");
    },
    /^\s*Cloudflare/
  );
});

test("while the way stays on screen after the deadline, no abandon is sent: Try again resumes the setup", async () => {
  const handler = host(() => tailscaleReady, {
    "/drafts": cloudflareSignIn,
    "/setups": (call) => new Promise<Result>((resolve) => call.signal?.addEventListener("abort", () => resolve(fail("reachability_unavailable")))),
    "/setups/abandon": () => ok({ abandoned: true, cancelled: false }),
  });
  await withScreen(
    handler,
    async ({ calls, settle, text }) => {
      await pause(120);
      await settle();
      assert.match(text(), /taking longer than it should/i, "the deadline ended the attempt");
      assert.deepEqual(abandonsOf(calls), []);
    },
    /^\s*Cloudflare/,
    { prepareDeadlineMs: 60 }
  );
});

test("a setup the host confirmed is abandoned when the way is left while the page reads the host's state afterwards", async () => {
  let answered = false;
  const handler = host(() => tailscaleReady, {
    "/drafts": cloudflareSignIn,
    "/setups": (call) => {
      answered = true;
      return setupStarted("op-confirmed", true, call.body?.attemptId);
    },
    // The follow-up read of the host's state (the one tied to the attempt) never answers until the page stops waiting for it.
    "/state": (call) => {
      if (!answered || !call.signal) return ok(idleState);
      return new Promise<Result>((resolve) => call.signal?.addEventListener("abort", () => resolve(fail("reachability_unavailable"))));
    },
    "/setups/abandon": () => ok({ abandoned: true, cancelled: true }),
  });
  await withScreen(
    handler,
    async ({ calls, pickRadio, settle }) => {
      await settle();
      assert.deepEqual(abandonsOf(calls), [], "still on the way: the setup stays for Try again");
      await pickRadio(/Temporary address/);
      await settle();
      assert.equal(abandonsOf(calls).length, 1, "a confirmed setup is not lost when the attempt ends during the follow-up read");
    },
    /^\s*Cloudflare/
  );
});

// ---------- defect 3: no new selection while a change is in flight ----------

test("the recommended radio is disabled and inert while Turn on is in flight", async () => {
  const slow = deferred<Result>();
  const handler = host(() => noTailscale, { "/operations": () => slow.promise });
  await withScreen(handler, async ({ calls, container, press, pickRadio, text }) => {
    assert.ok(container.querySelector("[aria-label='Choose a way']"));
    await pickRadio(/^\s*Cloudflare/);
    const before = draftsFor(calls).length;
    await press(/^Turn on remote access$/);
    const radio = container.querySelector("[aria-label='Choose a way'] input[value='localhost-run']") as HTMLInputElement;
    assert.equal(radio.disabled, true);
    await act(async () => radio.click());
    assert.equal(draftsFor(calls).length, before, "no new preparation");
    assert.equal(draftsFor(calls).at(-1), "cloudflare-named");
    assert.equal(radio.checked, false);
    assert.match(text(), /Cloudflare/);
    await act(async () => slow.resolve(fail("route_not_found")));
  });
});

test("the recommended radio is disabled while Allow is in flight", async () => {
  const slow = deferred<Result>();
  const effectful = action({ effects: { writes: ["/opt/x"], networkOrigins: [], requiresPrivilege: false, restartRequired: false } });
  const handler = host(() => noTailscale, {
    "/drafts": (call) => ok(draftOf(String(call.body?.providerId), call.body?.providerId === "cloudflare-named" ? [effectful] : [])),
    "/drafts/d-cloudflare-named/actions/act-1": () => slow.promise,
  });
  await withScreen(handler, async ({ calls, container, press, pickRadio }) => {
    assert.ok(container.querySelector("[aria-label='Choose a way']"));
    await pickRadio(/^\s*Cloudflare/);
    const before = draftsFor(calls).length;
    await press(/^Allow$/);
    const radio = container.querySelector("[aria-label='Choose a way'] input[value='localhost-run']") as HTMLInputElement;
    assert.equal(radio.disabled, true);
    await act(async () => radio.click());
    assert.equal(draftsFor(calls).length, before);
    await act(async () => slow.resolve(fail("route_not_found")));
  });
});

// ---------- defect 4: Funnel not allowed ----------

const funnelService = {
  providerId: "tailscale-funnel",
  providerLabel: "Tailscale · public address",
  draftId: "d-tailscale-funnel",
  usage: "session",
  committed: false,
  setup: { operationId: "op-1", actionId: "act-1", expectedConfigurationRevision: "r2" },
};
const blockedView = (nextActionId: string, href = "https://login.tailscale.com/admin/acls") => ({
  operationId: "op-1",
  revision: 1,
  state: "blocked",
  scope: { registryId: "r", scopeId: "s", providerId: "tailscale-funnel", configurationRevision: "r2", draftId: "d-tailscale-funnel" },
  evidence: { known: false, reason: "n" },
  nextAction: action({ id: nextActionId, kind: "open-url", label: "Ask an administrator to allow Funnel on this exact node", href, instructions: "Allow the funnel attribute." }),
  resources: [],
});
const funnelHost = (view: unknown) =>
  host(() => tailscaleReady, {
    "/state": () => ok({ ...idleState, services: [funnelService] }),
    "/drafts/d-tailscale-funnel": () => ok(draftOf("tailscale-funnel", [signIn])),
    "/setup-operations/op-1": () => ok(view),
  });

test("a Funnel setup blocked on the administrator step leaves Funnel in its place, disabled with the step, and the temporary address selected", async () => {
  await withScreen(funnelHost(blockedView("tailscale-funnel-policy")), async ({ calls, container,  text }) => {
    assert.match(container.querySelector("[aria-label='Choose a way'] input:checked")!.closest("label")!.textContent!, /Temporary address/);
    assert.ok(draftsFor(calls).includes("localhost-run"), "the temporary address is prepared");
    assert.doesNotMatch(text(), /can't be used now/, "it was never the selected way, so nothing is switched away from");
    assert.deepEqual([...container.querySelectorAll("[aria-label='Choose a way'] > label input")].map((node) => (node as HTMLInputElement).value).slice(0, 2), ["localhost-run", "tailscale-funnel"], "it keeps its place");
    const row = [...container.querySelectorAll("label")].find((node) => /Tailscale · public address/.test(node.textContent ?? ""))!;
    // RAISE rule 4: the missing step names the action in plain words.
    assert.match(row.textContent!, /An administrator needs to allow this address on the computer/);
    assert.equal(row.querySelector("input")!.disabled, true);
    const link = row.querySelector("a")!;
    assert.equal(link.getAttribute("href"), "https://login.tailscale.com/admin/acls");
  });
});

test("only the Funnel policy outcome demotes: another blocked step leaves Funnel selected", async () => {
  await withScreen(funnelHost(blockedView("tailscale-install")), async ({ container, text }) => {
    assert.match(container.querySelector("[aria-label='Choose a way'] input:checked")!.closest("label")!.textContent!, /Tailscale · public address/);
    assert.doesNotMatch(text(), /Using Temporary address instead/);
  }, /Tailscale · public address/);
});

test("an administrator link that is not https falls back to the Funnel help page", async () => {
  await withScreen(funnelHost(blockedView("tailscale-funnel-policy", "javascript:alert(1)")), async ({ container }) => {
    assert.ok(container.querySelector("[aria-label='Choose a way']"));
    const row = [...container.querySelectorAll("label")].find((node) => /Tailscale · public address/.test(node.textContent ?? ""))!;
    assert.equal(row.querySelector("a")!.getAttribute("href"), "https://tailscale.com/kb/1223/funnel");
  });
});

// ---------- defect 5: the known-false 15-minute line ----------

// Resolved the way Node does from reference-implementation, so it works whether npm hoists the package or not.
const gozarDir = new URL(
  ".",
  pathToFileURL(
    createRequire(new URL("../../../../../../reference-implementation/package.json", import.meta.url)).resolve("@tnunamak/gozar/package.json")
  )
);
const falseLine = "the plan limits a session to 15 minutes";
const addressFact = (id: string, value: string) => ({
  id, group: "address", label: "address conditions", known: true as const, value, affectsConsent: false, source: "provider", asOf: null,
});
const html = (providerId: string, values: string[]) =>
  renderToStaticMarkup(createElement(ConsentFacts, { providerId, facts: values.map((value, index) => addressFact(`c-${index}`, value)) as never }));

test("the legacy condition suppression remains for saved views and is absent from the current definition", () => {
  const definition = JSON.parse(readFileSync(new URL("adapters/providers/localhost-run/definition.json", gozarDir), "utf8"));
  assert.ok(
    !JSON.stringify(definition).includes(`"${falseLine}"`),
    "the current provider must not repeat the legacy limit"
  );
  assert.deepEqual([...knownFalseConditions["localhost-run"]!], [falseLine]);
  assert.deepEqual(Object.keys(knownFalseConditions), ["localhost-run"]);
});

test("the 15-minute line is hidden for localhost.run only; retention and cost terms with times stay", () => {
  const others = ["Logs retained for 30 days", "Free for 7 days, then costs $10"];
  const hidden = html("localhost-run", [...others, falseLine]);
  assert.ok(!hidden.includes(falseLine));
  for (const text of others) assert.ok(hidden.includes(text), text);
  assert.ok(html("another-provider", [falseLine]).includes(falseLine), "another provider keeps its own text");
  assert.ok(html("localhost-run", [`${falseLine}.`]).includes(`${falseLine}.`), "exact text only, never a pattern");
  assert.ok(html("localhost-run", ["a session lasts up to 15 minutes"]).includes("15 minutes"));
});

test("typed disclosures hide only the exact localhost-run false condition", () => {
  const value = { address: { conditions: [falseLine, "Logs retained for 30 days"] } };
  for (const providerId of ["localhost-run", "another-provider", undefined]) {
    const markup = renderToStaticMarkup(createElement(ConsentDisclosures, { value, providerId }));
    assert.equal(markup.includes(falseLine), providerId !== "localhost-run");
    assert.ok(markup.includes("Logs retained for 30 days"));
  }
});

test("a denied prerequisite on the selected way blocks it in place and never moves the person to another way", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let catalog = { ...noTailscale, providers: [way("localhost-run"), way("cloudflare-named")] };
  await withScreen(host(() => catalog), async ({ calls, container, settle, text }) => {
    assert.deepEqual(draftsFor(calls), ["localhost-run"]);
    catalog = { ...catalog, providers: catalog.providers.map((row) => row.providerId === "localhost-run"
      ? way("localhost-run", { prerequisites: [prerequisite("SSH permission", "denied")] }) : row) };
    for (let n = 0; n < 3; n++) {
      await act(async () => t.mock.timers.tick(3000));
      await settle();
    }
    assert.deepEqual(draftsFor(calls), ["localhost-run"], "Cloudflare is not prepared for the person");
    assert.match(container.querySelector("[aria-label='Choose a way'] input:checked")!.closest("label")!.textContent!, /Temporary address/);
    // RAISE rule 4: a machine-specific prerequisite is explained in plain words.
    assert.match(text(), /This way needs another step before it can work/);
    assert.doesNotMatch(text(), /Turn on remote access|instead/);
  });
});

test("a final review arriving after Funnel policy demotion cannot start the old way", async () => {
  const lateReview = deferred<Result>();
  const policy = deferred<Result>();
  const initial = candidate("tailscale-funnel");
  let reviews = 0;
  const handler = host(() => tailscaleReady, {
    "/state": () => ok({ ...idleState, services: [{ ...funnelService, committed: true }] }),
    "/drafts/d-tailscale-funnel": () => ok(draftOf("tailscale-funnel")),
    "/drafts/d-tailscale-funnel/review": () => ++reviews === 1
      ? ok({ id: "initial-review", kind: "route", candidate: initial }) : lateReview.promise,
    "/setup-operations/op-1": () => policy.promise,
    "/operations": () => { throw new Error("stale way must not start"); },
  });
  await withScreen(handler, async ({ calls, press, settle, container }) => {
    assert.equal(reviews, 1);
    initial.expiresAt = "2000-01-01T00:00:00.000Z";
    await press(/^Turn on remote access$/);
    assert.equal(reviews, 2, "the final refresh is actually pending");
    await act(async () => policy.resolve(ok(blockedView("tailscale-funnel-policy"))));
    await settle();
    assert.match(container.querySelector("[aria-label='Choose a way'] input:checked")!.closest("label")!.textContent!, /Tailscale · public address/, "the selection is kept, blocked");
    await act(async () => lateReview.resolve(ok({ id: "late-review", kind: "route", candidate: candidate("tailscale-funnel") })));
    await settle();
    assert.equal(calls.filter((call) => call.url === "/operations").length, 0);
    const other = [...container.querySelectorAll<HTMLInputElement>("[aria-label='Choose a way'] input[type=radio]")].find((node) => node.value === "localhost-run")!;
    assert.equal(other.disabled, false, "stale return clears busy");
  }, /Tailscale · public address/);
});

test("recommendation, rows and pinned usability agree on every provider prerequisite", () => {
  for (const providerId of ["localhost-run", "cloudflare-named"]) {
    for (const state of ["missing", "denied", "unknown", "present"]) {
      const provider = way(providerId, { prerequisites: [prerequisite("Client", state)] });
      const inventory = { ...noTailscale, providers: [provider] } as unknown as Parameters<typeof recommendedWay>[0];
      const row = inventory.providers[0]!;
      const blocked = state === "missing" || state === "denied";
      assert.equal(wayUnusable(row, {}), blocked);
      assert.equal(wayRow(row, {}).usable, !blocked);
      assert.equal(recommendedWay(inventory, {})?.providerId, blocked ? undefined : providerId);
    }
  }
});

for (const initialFailure of [false, true]) test(`setup polling survives ${initialFailure ? "an initial dashboard rejection" : "a hung dashboard refresh"}`, async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let capabilityReads = 0, setupReads = 0, finished = false;
  const never = deferred<Result>();
  const browser = action({ id: "tailscale-browser", kind: "open-url",
    step: { browser: { expiresAt: "2999-01-01T00:00:00.000Z", pollAfterMs: 2000 } } });
  const setupView = () => ({
    operationId: "setup-poll", revision: finished ? 9 : 1, state: finished ? "complete" : "pending",
    resources: [], evidence: { known: false }, nextAction: finished ? null : browser,
    scope: { providerId: "tailscale-funnel", draftId: null, configurationRevision: "r2" },
  });
  const handler = host(() => tailscaleReady, {
    "/host-capabilities": () => {
      capabilityReads++;
      if (initialFailure && capabilityReads === 1) return Promise.reject(new Error("offline"));
      if (!initialFailure && capabilityReads > 1) return never.promise;
      return ok({ "host.platform": { known: true, value: "linux" } });
    },
    "/state": () => ok({ ...idleState, services: [{
      providerId: "tailscale-funnel", providerLabel: "Tailscale", draftId: null, usage: "session", committed: true,
      setup: { operationId: "setup-poll", actionId: "tailscale-browser", expectedConfigurationRevision: "r2" },
    }] }),
    "/setup-operations/setup-poll": () => { setupReads++; return ok(setupView()); },
  });
  await withScreen(handler, async ({ container, settle }) => {
    if (initialFailure) { await act(async () => t.mock.timers.tick(3000)); await settle(); }
    // The card reads its setup once; the way's preparation reads it too.
    assert.ok(setupReads >= 1);
    assert.match(container.textContent ?? "", /Sign in to Tailscale to finish/);
    const before = setupReads;
    finished = true;
    await act(async () => t.mock.timers.tick(3000));
    await settle();
    assert.ok(setupReads > before, "the setup tick still reads the setup");
    assert.equal(container.querySelector('[aria-label="Sign in to Tailscale"]'), null);
  }, /Tailscale · public address/);
});

// R19: an assistant on the internet keeps the address it was given, and the temporary address changes within minutes.
const checkedWay = (container: Element) =>
  [...container.querySelectorAll("label")].find((node) => node.querySelector<HTMLInputElement>("input")?.checked)?.textContent ?? null;

test("for an assistant on the internet the page selects a ready way that keeps its address, never the temporary address", async () => {
  await withScreen(host(() => tailscaleReady), async ({ calls, container, settle }) => {
    await settle();
    assert.match(checkedWay(container) ?? "", /Tailscale · public address/);
    assert.ok(!calls.some((call) => call.url === "/drafts" && call.body?.providerId === "localhost-run"), "the temporary address is never prepared");
    assert.doesNotMatch(container.textContent ?? "", /needs an address that stays the same/);
    // It is still offered, last, under the folded Other ways, with the line for an assistant.
    const other = [...container.querySelectorAll("details")].find((node) => node.querySelector("summary")?.textContent === "Other ways");
    assert.ok(other, "an Other ways fold");
    const rows = [...other.querySelectorAll("label")].map((node) => node.textContent ?? "");
    assert.match(rows.at(-1) ?? "", /Temporary address/);
    assert.match(rows.at(-1) ?? "", /For a quick test only: the address can stop working within minutes\. You then have to add the new address to ChatGPT\./);
  }, undefined, { assistantReach: "internet", assistantName: "ChatGPT" });
});

// One rendered test for each thing the library can say about whether a way's address stays the same.
const cloudflareRow = async (declaration: Record<string, unknown>) => {
  const catalog = { ...noTailscale, providers: [way("cloudflare-named", declaration)] };
  let seen: { checked: string | null; text: string } = { checked: null, text: "" };
  await withScreen(host(() => projectCatalogFixture(catalog)), async ({ container, settle }) => {
    await settle();
    seen = { checked: checkedWay(container), text: container.textContent ?? "" };
  }, undefined, { assistantReach: "internet", assistantName: "ChatGPT" });
  return seen;
};
const CHANGES_NOTE = /You then have to add the new address to ChatGPT\./;
const UNKNOWN_NOTE = /DataConnect can't tell if this address will stay the same\. If it changes, give the assistant the new address\./;

test("for an assistant on the internet, a way that says its address stays the same is selected with no note about the address", async () => {
  const seen = await cloudflareRow({ addressStability: { known: true, value: "stable" } });
  assert.match(seen.checked ?? "", /Cloudflare/);
  assert.doesNotMatch(seen.text, CHANGES_NOTE);
  assert.doesNotMatch(seen.text, UNKNOWN_NOTE);
});

test("for an assistant on the internet, a way that says its address changes is not selected and says the new address must be added", async () => {
  const seen = await cloudflareRow({ addressStability: { known: true, value: "ephemeral" } });
  assert.equal(seen.checked, null);
  assert.match(seen.text, CHANGES_NOTE);
  assert.doesNotMatch(seen.text, UNKNOWN_NOTE);
});

test("for an assistant on the internet, a way whose address the library cannot judge is offered and selected, says so, and is not called temporary", async () => {
  const seen = await cloudflareRow({ addressStability: { known: false, reason: "not-observed" } });
  assert.match(seen.checked ?? "", /Cloudflare/);
  assert.match(seen.text, UNKNOWN_NOTE);
  assert.doesNotMatch(seen.text, CHANGES_NOTE);
  assert.doesNotMatch(seen.text, /temporary|can stop working within minutes/i);
  assert.doesNotMatch(seen.text, /needs an address that stays the same/);
});

test("for an assistant on the internet with no ready way that keeps its address, the page says so and selects nothing", async () => {
  const catalog = { ...noTailscale, providers: noTailscale.providers.filter((item) => item.providerId === "localhost-run" || item.providerId === "tailscale-funnel") };
  await withScreen(host(() => catalog), async ({ calls, container, settle }) => {
    await settle();
    // No way's data says it needs a free account, so the sentence does not claim one.
    assert.match(container.textContent ?? "", /ChatGPT needs an address that stays the same\. One way to get one: Tailscale\./);
    assert.doesNotMatch(container.textContent ?? "", /free account\./);
    assert.equal(checkedWay(container), null);
    assert.ok(!calls.some((call) => call.url === "/drafts"), "nothing is prepared until the person chooses");
  }, undefined, { assistantReach: "internet", assistantName: "ChatGPT" });
});

test("with no lasting way able to run, the page says what a lasting address needs before it offers the temporary one", async () => {
  const needsAccount = { needsAccount: { known: true, value: true }, accountFree: { known: true, value: true } };
  const catalog = { ...noTailscale, providers: [way("localhost-run"), way("tailscale-funnel", { ...stable, ...needsAccount, prerequisites: [prerequisite("local-setup", "missing")] })] };
  await withScreen(host(() => catalog), async ({ container, settle }) => {
    await settle();
    const sentence = [...container.querySelectorAll("p[role=status]")].find((node) => /needs an address that stays the same/.test(node.textContent ?? ""));
    assert.equal(sentence?.textContent, "ChatGPT needs an address that stays the same. One way to get one: Tailscale, with a free account.");
    const list = container.querySelector("fieldset[aria-label='Choose a way']")!;
    assert.ok(sentence!.compareDocumentPosition(list) & 4, "the sentence comes before the ways");
    assert.ok([...list.querySelectorAll("label")].some((node) => /Temporary address/.test(node.textContent ?? "")), "the temporary address is still offered");
    assert.equal(checkedWay(container), null, "it is offered, never recommended");
  }, undefined, { assistantReach: "internet", assistantName: "ChatGPT" });
});

test("the way the sentence names is the first one in this computer's list that keeps its address and is not ready", async () => {
  const notReady = { prerequisites: [prerequisite("domain", "missing")] };
  const catalog = { ...noTailscale, providers: [way("localhost-run"), way("cloudflare-named", notReady), way("ngrok-https-edge", notReady)] };
  await withScreen(host(() => catalog), async ({ container, settle }) => {
    await settle();
    assert.match(container.textContent ?? "", /Made-up Assistant needs an address that stays the same\. One way to get one: Cloudflare\./);
    assert.doesNotMatch(container.textContent ?? "", /Tailscale|One way to get one: ngrok/);
  }, undefined, { assistantReach: "internet", assistantName: "Made-up Assistant" });
});

test("with no way in the list that keeps its address, only the first sentence shows", async () => {
  const catalog = { ...noTailscale, providers: [way("localhost-run")] };
  await withScreen(host(() => catalog), async ({ container, settle }) => {
    await settle();
    assert.match(container.textContent ?? "", /Made-up Assistant needs an address that stays the same\./);
    assert.doesNotMatch(container.textContent ?? "", /One way to get one/);
  }, undefined, { assistantReach: "internet", assistantName: "Made-up Assistant" });
});

test("beside a way whose address has a port, the way's own note shows; beside the others, none", async () => {
  const note = "Made-up note the way wrote about its port.";
  const catalog = { ...noTailscale, providers: [
    way("localhost-run"),
    way("cloudflare-named", { portInAddress: { known: true, value: true }, portNote: note }),
    way("ngrok-https-edge", { portInAddress: { known: false, reason: "decided-at-start" }, portNote: note }),
  ] };
  await withScreen(host(() => projectCatalogFixture(catalog)), async ({ container, settle }) => {
    await settle();
    const rows = [...container.querySelectorAll("label")].map((node) => node.textContent ?? "");
    assert.equal(rows.filter((row) => row.includes(note)).length, 1);
    assert.match(rows.find((row) => row.includes(note)) ?? "", /Cloudflare/);
  }, undefined, { assistantReach: "internet", assistantName: "Made-up Assistant" });
});

test("an inventory without new facts renders the integration way list", async () => {
  const inventory = projectCatalogFixture({
    ...noTailscale,
    providers: [way("localhost-run"), way("own-address"), way("cloudflare-named"), way("ngrok-https-edge")],
  });
  await withScreen(host(() => inventory), async ({ container, settle }) => {
    await settle();
    const choices = container.querySelector('fieldset[aria-label="Choose a way"]');
    assert.ok(choices);
    const rows = [...choices.querySelectorAll("label")].map((label) => {
      const radio = label.querySelector("input")!;
      return [radio.getAttribute("aria-label"), label.querySelector(".pdpp-caption")?.textContent, radio.checked, radio.disabled];
    });
    // The captions, order, selection and fold from the integration list for this catalog.
    assert.deepEqual(rows, [
      ["Your own address", "Needs a web address you already use.", true, false],
      ["Cloudflare", "Needs a domain you own, set up with Cloudflare.", false, false],
      ["ngrok", "Needs an ngrok account. Check your plan for cost. ngrok shows its own warning page before your sign-in page.", false, false],
      ["Temporary address", "Free. No account. For a quick test only: the address can stop working within minutes. You then have to add the new address to Example Assistant.", false, false],
    ]);
    assert.equal(choices.querySelector("summary")?.textContent, "Other ways");
    assert.equal(choices.querySelector("details label input")?.getAttribute("aria-label"), "Temporary address");
    assert.doesNotMatch(container.textContent ?? "", /needs an address that stays the same|with a free account/);
  }, undefined, { assistantReach: "internet", assistantName: "Example Assistant" });
});

test("the assistant step adds \", with a free account\" when the named way's data says its account is free", async () => {
  const notReady = { ...stable, prerequisites: [prerequisite("domain", "missing")] };
  const catalog = { ...noTailscale, providers: [way("localhost-run"), way("cloudflare-named", { ...notReady, needsAccount: { known: true, value: true }, accountFree: { known: true, value: true } })] };
  await withScreen(host(() => projectCatalogFixture(catalog)), async ({ container, settle }) => {
    await settle();
    assert.match(container.textContent ?? "", /Made-up Assistant needs an address that stays the same\. One way to get one: Cloudflare, with a free account\./);
  }, undefined, { assistantReach: "internet", assistantName: "Made-up Assistant" });
});

test("in Settings, with no assistant, the temporary address keeps its place and gets the short line", async () => {
  await withScreen(host(() => noTailscale), async ({ container, settle }) => {
    await settle();
    assert.match(checkedWay(container) ?? "", /Temporary address/);
    assert.match(container.textContent ?? "", /Free\. No account\. For a quick test only: the address can stop working within minutes\./);
    assert.doesNotMatch(container.textContent ?? "", /DataConnect restarts|needs an address that stays the same/);
  });
});
