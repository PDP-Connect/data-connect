// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useOwnerPreferencesScope } from "./owner-account-context.ts";
import { OwnerAccountGate, OwnerAccountProvider, OwnerAccountScopeBoundary, ShellAccountDrawerAction, ShellAccountFooter, ShellAccountHeader } from "./shell-account.tsx";

let dom: JSDOM | undefined;
let root: Root | undefined;
let host: HTMLDivElement | undefined;
let previousFetch: typeof globalThis.fetch;
let previousGlobals = new Map<string, PropertyDescriptor | undefined>();

function PreferenceScopeProbe() {
  return <output>{useOwnerPreferencesScope()}</output>;
}

<<<<<<< HEAD
function mount(fetcher: typeof fetch, onSessionChange?: () => void, scope: { kind: "open" | "signed"; preferencesScope: string } | null = { kind: "signed", preferencesScope: "scope-maya" }, url = "http://localhost/") {
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url });
=======
function mount(fetcher: typeof fetch, onSessionChange?: () => void, scope: { kind: "open" | "signed"; preferencesScope: string } | null = { kind: "signed", preferencesScope: "scope-maya" }, answer: unknown = null) {
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
  host = dom.window.document.createElement("div");
  dom.window.document.body.append(host);
  const browserGlobals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    PageTransitionEvent: dom.window.PageTransitionEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  previousGlobals = new Map(Object.keys(browserGlobals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(browserGlobals)) {
    Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
  }
  previousFetch = globalThis.fetch;
  globalThis.fetch = fetcher;
  root = createRoot(host);
  act(() => root?.render(
    <OwnerAccountScopeBoundary answer={answer} scope={scope}>
      <OwnerAccountProvider onSessionChange={onSessionChange}>
        <main>
          <OwnerAccountGate onRetry={() => undefined}>
            <h1>Home content</h1>
            <PreferenceScopeProbe />
          </OwnerAccountGate>
          <aside aria-label="Desktop account"><ShellAccountFooter /></aside>
          <aside aria-label="Mobile account"><ShellAccountHeader /></aside>
          <aside aria-label="Mobile drawer sign out"><ShellAccountDrawerAction /></aside>
        </main>
      </OwnerAccountProvider>
    </OwnerAccountScopeBoundary>
  ));
  return dom.window;
}

function changeVisibility(state: "hidden" | "visible") {
  if (!dom) throw new Error("Browser test is not mounted");
  const { document, Event } = dom.window;
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  act(() => document.dispatchEvent(new Event("visibilitychange")));
}

async function flush() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  host = undefined;
  globalThis.fetch = previousFetch;
  if (dom) dom.window.close();
  dom = undefined;
  for (const [name, descriptor] of previousGlobals) {
    if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[name];
    else Object.defineProperty(globalThis, name, descriptor);
  }
  previousGlobals.clear();
});

test("an admitted open person gets a preference scope without sign-out controls", async () => {
  mount(async () => Response.json({
    object: "owner_account",
    name: null,
    csrfToken: null,
    preferencesScope: "scope-local",
  }), undefined, { kind: "open", preferencesScope: "scope-local" });
  await flush();
  assert.equal(host?.querySelector("output")?.textContent, "open:scope-local");
  assert.equal(host?.querySelector("form"), null);
});

const mayaAnswer = { object: "owner_account", name: "Maya", csrfToken: "token-1", preferencesScope: "scope-maya" };

test("a page the server drew from its own read of the session stays drawn while the browser confirms it", async () => {
  const releases: Array<(response: Response) => void> = [];
  let requests = 0;
  const fetcher = () => {
    requests += 1;
    return new Promise<Response>(resolve => releases.push(resolve));
  };
  let changed = 0;
  mount(fetcher as typeof fetch, () => { changed += 1; }, { kind: "signed", preferencesScope: "scope-maya" }, mayaAnswer);
  assert.equal(requests, 1, "the browser still asks the server who is signed in");
  assert.match(host?.textContent ?? "", /Home content/);
  assert.doesNotMatch(host?.textContent ?? "", /Checking your session/);
  await act(async () => releases[0]?.(Response.json(mayaAnswer)));
  assert.match(host?.textContent ?? "", /Home content/);
  assert.equal(changed, 0);
});

test("a signed-in browser with no CSRF cookie starts from no answer and reaches its account without reloading", async () => {
  // The server drew no starting account (the browser sent no CSRF cookie), so the first check is a
  // foreground one. Its answer sets the cookie; the next check sees the same token and must not reload.
  let changed = 0;
  let requests = 0;
  const fetcher = async () => {
    requests += 1;
    return Response.json(mayaAnswer);
  };
  mount(fetcher as typeof fetch, () => { changed += 1; }, { kind: "signed", preferencesScope: "scope-maya" }, null);
  await flush();
  assert.equal(requests, 1);
  assert.match(host?.textContent ?? "", /Home content/);
  assert.equal(host?.querySelector<HTMLInputElement>('input[name="_csrf"]')?.value, "token-1");
  changeVisibility("hidden");
  changeVisibility("visible");
  await flush();
  assert.equal(requests, 2, "the account is checked again when the page returns");
  assert.match(host?.textContent ?? "", /Home content/);
  assert.equal(changed, 0, "no reload: both answers carry the token the browser now holds");
});

test("a confirming check that finds a different session replaces the page the server drew", async () => {
  let changed = 0;
  mount(async () => Response.json({ ...mayaAnswer, csrfToken: "token-2" }), () => { changed += 1; }, { kind: "signed", preferencesScope: "scope-maya" }, mayaAnswer);
  await flush();
  assert.equal(changed, 1);
  assert.doesNotMatch(host?.textContent ?? "", /Home content/);
});

test("a confirming check that finds the session gone replaces the page the server drew", async () => {
  let changed = 0;
  mount(async () => new Response(null, { status: 401 }), () => { changed += 1; }, { kind: "signed", preferencesScope: "scope-maya" }, mayaAnswer);
  await flush();
  assert.equal(changed, 1);
  assert.doesNotMatch(host?.textContent ?? "", /Home content/);
});

test("clears on hide, deduplicates history restore events, and refreshes on return", async () => {
  const requests: Array<{ signal?: AbortSignal }> = [];
  const releases: Array<(response: Response) => void> = [];
  const fetcher = (_input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ signal: init?.signal as AbortSignal | undefined });
    return new Promise<Response>(resolve => releases.push(resolve));
  };
  const browser = mount(fetcher as typeof fetch);
  assert.match(host?.textContent ?? "", /Checking your session/);
  assert.doesNotMatch(host?.textContent ?? "", /Home content/);
  assert.equal(host?.textContent?.includes("Maya"), false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.signal?.aborted, false);

  await act(async () => releases[0]?.(new Response(JSON.stringify({ object: "owner_account", name: "Maya", csrfToken: "token-1", preferencesScope: "scope-maya" }), { status: 200 })));
  assert.equal(host?.querySelectorAll("summary").length, 2);
  assert.equal(host?.querySelectorAll('form[action="/owner/logout"][method="post"]').length, 3);
  assert.equal(host?.querySelector("form")?.getAttribute("action"), "/owner/logout");
  assert.equal(host?.querySelector("form")?.getAttribute("method"), "post");
  assert.equal(host?.querySelector<HTMLInputElement>('input[name="_csrf"]')?.value, "token-1");
  assert.equal(host?.querySelectorAll('button[type="submit"]').length, 3);

  act(() => browser.dispatchEvent(new browser.PageTransitionEvent("pagehide")));
  assert.equal(host?.textContent?.includes("Maya"), false);
  assert.equal(requests[0]?.signal?.aborted, true);

  changeVisibility("hidden");
  act(() => browser.dispatchEvent(new browser.PageTransitionEvent("pageshow", { persisted: true })));
  assert.equal(requests.length, 1, "a persisted page hidden during pageshow waits for visibility");

  changeVisibility("visible");
  assert.equal(requests.length, 2);
  act(() => browser.dispatchEvent(new browser.PageTransitionEvent("pageshow", { persisted: true })));
  assert.equal(requests.length, 2, "the paired pageshow event does not refresh twice");

  changeVisibility("hidden");
  assert.equal(requests[1]?.signal?.aborted, true);
  act(() => releases[1]?.(new Response(JSON.stringify({ object: "owner_account", name: "Stale name", csrfToken: "stale", preferencesScope: "scope-maya" }), { status: 200 })));
  assert.equal(host?.textContent?.includes("Stale name"), false);

  changeVisibility("visible");
  assert.equal(requests.length, 3);
  await act(async () => releases[2]?.(new Response(JSON.stringify({ object: "owner_account", name: "Maya", csrfToken: "token-1", preferencesScope: "scope-maya" }), { status: 200 })));
  assert.equal(host?.querySelector<HTMLInputElement>('input[name="_csrf"]')?.value, "token-1");
  assert.match(host?.textContent ?? "", /Home content/);

  act(() => {
    browser.dispatchEvent(new browser.PageTransitionEvent("pagehide", { persisted: true }));
    assert.equal(host?.textContent?.includes("Maya"), false, "account is gone when pagehide returns");
  });
  assert.equal(requests[2]?.signal?.aborted, true);
});

test("a different session token reloads without showing the new account", async () => {
  let sessionChanges = 0;
  const requests: Array<{ signal?: AbortSignal }> = [];
  const releases: Array<(response: Response) => void> = [];
  const fetcher = (_input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ signal: init?.signal as AbortSignal | undefined });
    return new Promise<Response>(resolve => releases.push(resolve));
  };
  mount(fetcher as typeof fetch, () => { sessionChanges += 1; });
  await act(async () => releases[0]?.(new Response(JSON.stringify({ object: "owner_account", name: "Maya", csrfToken: "token-a", preferencesScope: "scope-maya" }), { status: 200 })));

  changeVisibility("hidden");
  changeVisibility("visible");
  assert.equal(requests.length, 2);
  await act(async () => releases[1]?.(new Response(JSON.stringify({ object: "owner_account", name: "Nina", csrfToken: "token-b", preferencesScope: "scope-maya" }), { status: 200 })));

  assert.equal(sessionChanges, 1);
  assert.equal(host?.textContent?.includes("Nina"), false);
  assert.equal(host?.querySelector<HTMLInputElement>('input[name="_csrf"]')?.value, undefined);
});

test("a confirmed sign-out signal hides the previous page and removes its Explore filter", async () => {
  let sessionChanges = 0;
  const account = { object: "owner_account", name: "Maya", csrfToken: "csrf-maya", preferencesScope: "scope-maya" };
  const replies = [
    Response.json(account),
    new Response(null, { status: 401 }),
    Response.json({ ...account, name: "Nina", preferencesScope: "scope-nina" }),
  ];
  const browser = mount(async () => {
    const reply = replies.shift();
    assert.ok(reply);
    return reply;
  }, () => { sessionChanges += 1; });
  await flush();
  assert.equal(host?.querySelector("output")?.textContent, "person:scope-maya");
  browser.history.replaceState(null, "", "/explore?q=old-filter");

  act(() => {
    browser.dispatchEvent(new browser.StorageEvent("storage", { key: "pdpp.owner.signOut", newValue: "signal" }));
    assert.equal(host?.querySelector("output"), null);
    assert.doesNotMatch(host?.textContent ?? "", /Home content|Maya/);
  });
  assert.equal(browser.location.pathname, "/explore");
  assert.equal(browser.location.search, "");
  await flush();
  assert.equal(host?.querySelector("output"), null, "a tab without a session stays cleared");

  act(() => browser.dispatchEvent(new browser.Event("focus")));
  await flush();
  assert.equal(sessionChanges, 1, "a changed scope normalizes the old page before showing a new account");
  assert.equal(host?.querySelector("output"), null);
  assert.equal(replies.length, 0);
});

test("a refused sign-out with no session name sends nothing again, says so, and sends no cross-tab signal", async () => {
  let nativeSubmissions = 0;
  const browser = mount(async (input) => {
    if (String(input).endsWith("/owner/logout")) return new Response(null, { status: 403 });
    return Response.json({ object: "owner_account", name: "Maya", csrfToken: "csrf-maya", preferencesScope: "scope-maya" });
  });
  await flush();
  const form = host?.querySelector("form");
  assert.ok(form);
  Object.defineProperty(form, "submit", { value: () => { nativeSubmissions += 1; } });
  act(() => form.dispatchEvent(new browser.Event("submit", { bubbles: true, cancelable: true })));
  await flush();
  assert.equal(nativeSubmissions, 0);
  assert.match(host?.textContent ?? "", /Couldn.t sign out/);
  assert.equal(browser.localStorage.getItem("pdpp.owner.signOut"), null);
  assert.equal(host?.querySelector("output")?.textContent, "person:scope-maya");
});

test("a remembered page stays hidden across history restore until its scope is verified", async () => {
  const replies: Array<(response: Response) => void> = [];
  const browser = mount(() => new Promise<Response>(resolve => replies.push(resolve)));
  const account = { object: "owner_account", name: "Maya", csrfToken: "csrf-maya", preferencesScope: "scope-maya" };
  await act(async () => replies.shift()?.(Response.json(account)));
  browser.history.replaceState(null, "", "/explore?q=old-filter&saved_view_scope=person%3Ascope-maya");

  act(() => {
    browser.dispatchEvent(new browser.PageTransitionEvent("pagehide", { persisted: true }));
    assert.equal(host?.querySelector("h1"), null);
  });
  act(() => browser.dispatchEvent(new browser.PageTransitionEvent("pageshow", { persisted: true })));
  assert.equal(replies.length, 1);
  assert.equal(host?.querySelector("h1"), null, "the saved page remains hidden during the check");
  await act(async () => replies.shift()?.(Response.json(account)));
  assert.match(host?.textContent ?? "", /Home content/);
});

test("a newly unauthenticated session reloads after the previous account clears", async () => {
  let sessionChanges = 0;
  const replies = [
    new Response(JSON.stringify({ object: "owner_account", name: "Maya", csrfToken: "token-a", preferencesScope: "scope-maya" }), { status: 200 }),
    new Response("unauthorized", { status: 401 }),
  ];
  mount(async () => {
    const reply = replies.shift();
    assert.ok(reply);
    return reply;
  }, () => { sessionChanges += 1; });
  await flush();
  changeVisibility("hidden");
  changeVisibility("visible");
  await flush();
  assert.equal(sessionChanges, 1);
  assert.equal(host?.querySelector("form"), null);
});

test("does not show account controls for an invalid response", async () => {
  mount((async () => new Response(JSON.stringify({ object: "owner_account", name: "Maya" }), { status: 200 })) as typeof fetch);
  await flush();
  assert.doesNotMatch(host?.textContent ?? "", /Home content/);
  assert.equal(host?.textContent?.includes("Maya"), false);
  assert.equal(host?.querySelector("form"), null);
  assert.ok(host?.querySelector('[role="status"]'));
});

test("the first account read must match the server-rendered scope before page content appears", async () => {
  let sessionChanges = 0;
  mount(async () => Response.json({ object: "owner_account", name: "Nina", csrfToken: "token-nina", preferencesScope: "scope-nina" }), () => { sessionChanges += 1; });
  await flush();
  assert.equal(sessionChanges, 1);
  assert.doesNotMatch(host?.textContent ?? "", /Home content|Nina/);
  assert.ok(host?.querySelector('[role="status"]'));
});

test("without a server-rendered scope, account data cannot unlock page content", async () => {
  mount(async () => Response.json({ object: "owner_account", name: "Maya", csrfToken: "token-maya", preferencesScope: "scope-maya" }), undefined, null);
  await flush();
  assert.doesNotMatch(host?.textContent ?? "", /Home content|Maya/);
  assert.ok(host?.querySelector('[role="status"]'));
  assert.ok(host?.querySelector('button[type="button"]'));
});

for (const [label, preferencesScope] of [["missing", undefined], ["empty", ""], ["not a valid scope", "scope maya!"], ["null", null]] as const) {
  test(`a signed account with a ${label} preference scope is unavailable, not a session change that reloads again`, async () => {
    let sessionChanges = 0;
    const account: Record<string, unknown> = { object: "owner_account", name: "Maya", csrfToken: "csrf-maya" };
    if (preferencesScope !== undefined) account.preferencesScope = preferencesScope;
    mount(async () => Response.json(account), () => { sessionChanges += 1; });
    await flush();
    assert.equal(sessionChanges, 0, "reloading would meet the same answer, so nothing reloads");
    assert.doesNotMatch(host?.textContent ?? "", /Home content|Maya/);
    assert.equal(host?.querySelector("form"), null);
    assert.match(host?.textContent ?? "", /could not be verified/);
  });
}

function mountSigningOut(afterLostAnswer: () => Promise<Response>) {
  let nativeSubmissions = 0;
  const sessionChecks: string[] = [];
  const browser = mount(async (input) => {
    const url = String(input);
    if (url.endsWith("/owner/logout")) throw new TypeError("connection dropped");
    if (sessionChecks.length === 0 && !url.includes("done")) {
      sessionChecks.push("mount");
      return Response.json({ object: "owner_account", name: "Maya", csrfToken: "csrf-maya", preferencesScope: "scope-maya" });
    }
    sessionChecks.push(url);
    return afterLostAnswer();
  });
  return { browser, nativeSubmissions: () => nativeSubmissions, sessionChecks, submit: async () => {
    await flush();
    const form = host?.querySelector("form");
    assert.ok(form);
    Object.defineProperty(form, "submit", { value: () => { nativeSubmissions += 1; } });
    act(() => form.dispatchEvent(new browser.Event("submit", { bubbles: true, cancelable: true })));
    await flush();
  } };
}

test("a sign-out whose answer was lost does not resubmit when the session has already ended", async () => {
  const flow = mountSigningOut(async () => new Response(null, { status: 401 }));
  await flow.submit();
  assert.equal(flow.nativeSubmissions(), 0, "a second sign-out would carry a token for a session that is gone");
  assert.ok(flow.sessionChecks.some((url) => url.includes("/owner/sessions")), "it looked at the session first");
  assert.ok(flow.browser.localStorage.getItem("pdpp.owner.signOut"), "other tabs are told");
});

// Risk: with no session name on the page, equal CSRF tokens were taken as the same session, but a CSRF token is not
// specific to a session, so the resend could end a session that had replaced this one.
test("a sign-out whose answer was lost is not resent on an equal CSRF token alone", async () => {
  const flow = mountSigningOut(async () => Response.json({ object: "owner_account", name: "Maya", csrfToken: "csrf-maya", preferencesScope: "scope-maya" }));
  await flow.submit();
  assert.equal(flow.nativeSubmissions(), 0);
  assert.equal(flow.browser.localStorage.getItem("pdpp.owner.signOut"), null);
  assert.match(host?.textContent ?? "", /Couldn.t sign out/);
  assert.ok(flow.sessionChecks.filter((url) => url.includes("/owner/sessions")).length >= 2, "the account was read again");
});

test("a sign-out whose answer was lost and whose session cannot be checked says so and does not resubmit", async () => {
  const flow = mountSigningOut(async () => { throw new TypeError("still offline"); });
  await flow.submit();
  assert.equal(flow.nativeSubmissions(), 0);
  assert.equal(flow.browser.localStorage.getItem("pdpp.owner.signOut"), null);
  assert.match(host?.textContent ?? "", /Couldn.t sign out/);
  assert.equal(host?.querySelector<HTMLButtonElement>("button.signOut, form button[type=submit]")?.disabled, false, "the button can be pressed again");
});

const MAYA = { object: "owner_account", name: "Maya", csrfToken: "csrf-maya", preferencesScope: "scope-maya" };

function mountWithRecheck(recheck: () => Promise<Response>) {
  let calls = 0;
  const browser = mount(async () => (calls++ === 0 ? Response.json(MAYA) : recheck()));
  return { browser, calls: () => calls };
}

test("coming back to a tab keeps the page and what was typed on it while the session is rechecked", async () => {
  let release: (response: Response) => void = () => undefined;
  const flow = mountWithRecheck(() => new Promise<Response>((resolve) => { release = resolve; }));
  await flush();
  assert.match(host?.textContent ?? "", /Home content/);
  host?.querySelector("main")?.setAttribute("data-typed", "draft");

  changeVisibility("hidden");
  changeVisibility("visible");
  act(() => flow.browser.dispatchEvent(new flow.browser.Event("focus")));
  assert.equal(flow.calls(), 2, "one background check for the return, and focus does not start a second while it runs");
  assert.match(host?.textContent ?? "", /Home content/, "the page stays while the check runs");
  assert.doesNotMatch(host?.textContent ?? "", /Checking your session/);
  assert.equal(host?.querySelector("main")?.getAttribute("data-typed"), "draft", "the page was not unmounted");

  await act(async () => release(Response.json(MAYA)));
  assert.match(host?.textContent ?? "", /Home content/);
  assert.equal(host?.querySelector("main")?.getAttribute("data-typed"), "draft");
});

test("focusing the window rechecks in the background without replacing the page", async () => {
  const flow = mountWithRecheck(async () => Response.json(MAYA));
  await flush();
  host?.querySelector("main")?.setAttribute("data-typed", "draft");
  act(() => flow.browser.dispatchEvent(new flow.browser.Event("focus")));
  assert.match(host?.textContent ?? "", /Home content/);
  await flush();
  assert.equal(flow.calls(), 2);
  assert.equal(host?.querySelector("main")?.getAttribute("data-typed"), "draft");
  assert.match(host?.textContent ?? "", /Home content/);
});

test("a background recheck that finds a different session still reloads, and one that cannot be answered shows the gate", async () => {
  let changes = 0;
  let calls = 0;
  const replies = [() => Response.json(MAYA), () => Response.json({ ...MAYA, csrfToken: "csrf-other" }), () => { throw new TypeError("offline"); }];
  const browser = mount(async () => replies[calls++ % 3]!(), () => { changes += 1; });
  await flush();
  act(() => browser.dispatchEvent(new browser.Event("focus")));
  await flush();
  assert.equal(changes, 1, "a different session is a session change");
});

test("a background recheck that cannot be answered replaces the page with the could-not-be-verified notice", async () => {
  const flow = mountWithRecheck(async () => { throw new TypeError("offline"); });
  await flush();
  act(() => flow.browser.dispatchEvent(new flow.browser.Event("focus")));
  await flush();
  assert.match(host?.textContent ?? "", /could not be verified/);
  assert.doesNotMatch(host?.textContent ?? "", /Home content/);
});

// Risk: after a first check that failed, focusing the window did nothing (a background check needs a confirmed
// account), so the could-not-be-verified notice stayed until the person found the retry button.
test("focusing the window after a first check that failed checks again and shows the page when it answers", async () => {
  let calls = 0;
  const browser = mount(async () => {
    if (calls++ === 0) throw new TypeError("offline");
    return Response.json(MAYA);
  });
  await flush();
  assert.match(host?.textContent ?? "", /could not be verified/);
  act(() => browser.dispatchEvent(new browser.Event("focus")));
  await flush();
  assert.equal(calls, 2);
  assert.match(host?.textContent ?? "", /Home content/);
  assert.doesNotMatch(host?.textContent ?? "", /could not be verified/);
});

// Risk: a background check compared only the token and scope, so the same session returning a new name kept the old
// name on screen.
test("a background recheck of the same session with a new name shows the new name", async () => {
  const flow = mountWithRecheck(async () => Response.json({ ...MAYA, name: "Maya Renamed" }));
  await flush();
  assert.match(host?.textContent ?? "", /Maya/);
  assert.doesNotMatch(host?.textContent ?? "", /Maya Renamed/);
  act(() => flow.browser.dispatchEvent(new flow.browser.Event("focus")));
  await flush();
  assert.match(host?.textContent ?? "", /Maya Renamed/);
});

// Risk: a remembered Explore page whose account answer had no usable scope returned early, so the page stayed on
// "Checking your session" or blank with no way to try again. Oracle: the notice and its button.
for (const [label, account] of [
  ["no scope", { object: "owner_account", name: "Maya", csrfToken: "csrf-maya" }],
  ["a malformed scope", { object: "owner_account", name: "Maya", csrfToken: "csrf-maya", preferencesScope: "scope maya!" }],
  ["a null scope", { object: "owner_account", name: null, csrfToken: null, preferencesScope: null }],
  ["no account at all", { object: "something_else" }],
] as const) {
  test(`a remembered view whose account answer has ${label} says the session could not be verified, with a retry`, async () => {
    let sessionChanges = 0;
    mount(async () => Response.json(account), () => { sessionChanges += 1; }, { kind: "signed", preferencesScope: "scope-maya" },
      "http://localhost/explore?q=old-filter&saved_view_scope=person%3\u0061scope-maya");
    await flush();
    assert.equal(sessionChanges, 0, "reloading would meet the same answer");
    assert.doesNotMatch(host?.textContent ?? "", /Home content|Checking your session/);
    assert.match(host?.textContent ?? "", /could not be verified/);
    assert.ok(host?.querySelector('button[type="button"]'), "there is a retry");
  });
}

const SIGNED = { object: "owner_account", name: "Maya", csrfToken: "csrf-maya", preferencesScope: "scope-maya", sessionRef: "ref-maya-1" };

type Reply = (signal: AbortSignal | undefined, callNumber: number) => Promise<Response>;
/** The account read on mount, then whatever each sign-out post and each session check does. */
function mountSignOutFlow(post: Reply, check: Reply, account: Record<string, unknown> = SIGNED) {
  let nativeSubmissions = 0;
  const posted: string[] = [];
  const checks: string[] = [];
  let mounted = false;
  const browser = mount(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/owner/logout")) {
      posted.push(String(init?.body));
      return post(init?.signal as AbortSignal | undefined, posted.length);
    }
    if (!mounted) {
      mounted = true;
      return Response.json(account);
    }
    checks.push(url);
    return check(init?.signal as AbortSignal | undefined, checks.length);
  });
  let submittedWith: string | null = null;
  return {
    browser,
    checks,
    posted,
    nativeSubmissions: () => nativeSubmissions,
    resentWith: () => submittedWith,
    async submit(settle: () => Promise<void> = flush) {
      await settle();
      const form = host?.querySelector("form");
      assert.ok(form);
      Object.defineProperty(form, "submit", {
        configurable: true,
        value: () => {
          nativeSubmissions += 1;
          submittedWith = (form.querySelector<HTMLInputElement>('input[name="session_ref"]'))?.value ?? null;
        },
      });
      act(() => form.dispatchEvent(new browser.Event("submit", { bubbles: true, cancelable: true })));
      await settle();
    },
  };
}
const never: Reply = (signal) => new Promise((_resolve, reject) => {
  signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
});
/** Let queued promise work run without waiting on a timer, so a test can hold the clock still. */
async function settleWithoutTimers() {
  await act(async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); });
}
const ended = SIGNED && (async () => new Response(null, { status: 401 }));
const sameSession = async () => Response.json(SIGNED);
const replaced = async () => Response.json({ ...SIGNED, csrfToken: "csrf-new", sessionRef: "ref-new-2" });

test("a sign-out names the session its page was drawn for, in the post and in the form", async () => {
  const flow = mountSignOutFlow(async () => new Response(null, { status: 204 }), sameSession);
  await flow.submit();
  assert.match(flow.posted[0] ?? "", /session_ref=ref-maya-1/);
  assert.match(flow.posted[0] ?? "", /_csrf=csrf-maya/);
  assert.equal(host?.querySelector<HTMLInputElement>('input[name="session_ref"]')?.value, "ref-maya-1");
  assert.deepEqual(flow.checks, [], "a clear success looks at nothing");
  assert.ok(flow.browser.localStorage.getItem("pdpp.owner.signOut"));
  assert.equal(flow.nativeSubmissions(), 0);
});

// Every answer that does not say the sign-out worked is treated the same way: look at the session, within a deadline,
// and send the sign-out again only when the server says this is still the same session.
for (const [label, firstPost] of [
  ["a dropped connection", async () => { throw new TypeError("connection dropped"); }],
  ["an unexpected status", async () => new Response("oops", { status: 500 })],
  ["a refusal", async () => new Response(null, { status: 403 })],
] as const) {
  // The first post gets the odd answer; a second post, if one is made, succeeds.
  const post: Reply = (_signal, n) => (n === 1 ? firstPost() : Promise.resolve(new Response(null, { status: 204 })));

  test(`after ${label}, a session that has ended is not signed out again`, async () => {
    const flow = mountSignOutFlow(post, ended);
    await flow.submit();
    assert.equal(flow.checks.length, 1, "the session was looked at before anything was sent again");
    assert.equal(flow.posted.length, 1);
    assert.ok(flow.browser.localStorage.getItem("pdpp.owner.signOut"), "other tabs are told");
  });

  test(`after ${label}, a session that is the same one is signed out again by a post that names it`, async () => {
    const flow = mountSignOutFlow(post, sameSession);
    await flow.submit();
    assert.equal(flow.checks.length, 1);
    assert.equal(flow.posted.length, 2);
    assert.match(flow.posted[1] ?? "", /session_ref=ref-maya-1/, "the resend carries the session the server confirmed");
    assert.equal(flow.nativeSubmissions(), 0, "the resend is not a native form submit, which has no deadline or message");
    assert.ok(flow.browser.localStorage.getItem("pdpp.owner.signOut"), "the resend signed out");
  });

  test(`after ${label}, a different session in the browser is never signed out`, async () => {
    const flow = mountSignOutFlow(post, replaced);
    await flow.submit();
    assert.equal(flow.posted.length, 1, "the replacement session is not this page's to end");
    assert.equal(flow.nativeSubmissions(), 0);
    assert.equal(flow.browser.localStorage.getItem("pdpp.owner.signOut"), null);
  });

  test(`after ${label}, a session that cannot be looked at says so and sends nothing`, async () => {
    const flow = mountSignOutFlow(post, async () => new Response("down", { status: 503 }));
    await flow.submit();
    assert.equal(flow.posted.length, 1);
    assert.match(host?.textContent ?? "", /Couldn.t sign out/);
    assert.equal(host?.querySelector<HTMLButtonElement>('form button[type="submit"]')?.disabled, false);
  });
}

// Risk: a CSRF token is the same across sessions, so an answer without the server's name for the session could not
// tell this session from a replacement, and the resend then ended the replacement.
test("when the answer after a lost sign-out has no session name, nothing is sent again and the account is read again", async () => {
  const flow = mountSignOutFlow(async () => new Response("oops", { status: 500 }), async () => Response.json({ ...SIGNED, sessionRef: undefined }));
  await flow.submit();
  assert.equal(flow.posted.length, 1, "equal CSRF tokens are not identity");
  assert.equal(flow.nativeSubmissions(), 0);
  assert.equal(flow.browser.localStorage.getItem("pdpp.owner.signOut"), null);
  assert.equal(flow.checks.length, 2, "one look at the session, one read of the account");
  assert.match(host?.textContent ?? "", /Couldn.t sign out/);
});

// Risk: a tab that holds an account view with no session name sent its first sign-out with nothing to fence it, and
// the server then ended whatever session the browser's cookie carried by then, which may be a later sign-in.
const UNNAMED = { ...SIGNED, sessionRef: undefined };
test("a first click with an account view that has no session name signs nothing out: it refreshes the view and asks again", async () => {
  const flow = mountSignOutFlow(async () => new Response(null, { status: 204 }), async () => Response.json(SIGNED), UNNAMED);
  await flow.submit();
  assert.equal(flow.posted.length, 0, "the same name and scope is also what a fresh sign-in of the same person shows");
  assert.equal(flow.browser.localStorage.getItem("pdpp.owner.signOut"), null);
  assert.equal(flow.checks.length, 2, "the account was read, then the page's view was read again");
  assert.match(host?.textContent ?? "", /Your session was refreshed\. Choose Sign out again\./);
  assert.equal(host?.querySelector<HTMLInputElement>('input[name="session_ref"]')?.value, "ref-maya-1", "the view is now named");
  assert.equal(host?.querySelector<HTMLButtonElement>('form button[type="submit"]')?.disabled, false);

  await flow.submit();
  assert.equal(flow.posted.length, 1, "the click against the named view posts");
  assert.match(flow.posted[0] ?? "", /session_ref=ref-maya-1/);
  assert.ok(flow.browser.localStorage.getItem("pdpp.owner.signOut"));
});

test("a first click with an account view that has no session name sends nothing when the server still names none", async () => {
  const flow = mountSignOutFlow(async () => new Response(null, { status: 204 }), async () => Response.json(UNNAMED), UNNAMED);
  await flow.submit();
  assert.equal(flow.posted.length, 0, "an unnamed sign-out would end whatever session the cookie carries");
  assert.equal(flow.nativeSubmissions(), 0);
  assert.equal(flow.browser.localStorage.getItem("pdpp.owner.signOut"), null);
  assert.match(host?.textContent ?? "", /Couldn.t sign out/);
  assert.equal(host?.querySelector<HTMLButtonElement>('form button[type="submit"]')?.disabled, false);
});

test("a first click with an account view that has no session name sends nothing when the account has changed", async () => {
  const flow = mountSignOutFlow(async () => new Response(null, { status: 204 }), async () => Response.json({ ...SIGNED, name: "Nina" }), UNNAMED);
  await flow.submit();
  assert.equal(flow.posted.length, 0, "the page was drawn for a different account than the browser holds");
  assert.equal(flow.browser.localStorage.getItem("pdpp.owner.signOut"), null);
});

test("a first click with an account view that has no session name ends as signed out when the session is already gone", async () => {
  const flow = mountSignOutFlow(async () => new Response(null, { status: 204 }), ended, UNNAMED);
  await flow.submit();
  assert.equal(flow.posted.length, 0);
  assert.ok(flow.browser.localStorage.getItem("pdpp.owner.signOut"));
});

// Risk: a 403 was read as "signed out", but the server also answers 403 for a paused or removed person whose session
// is still valid and whose cookie it does not revoke; the page then told every tab the person was signed out.
test("a 403 when the session is looked at is not a sign-out: nothing is broadcast and the failure text shows", async () => {
  const forbidden = async () => new Response(null, { status: 403 });
  const afterLost = mountSignOutFlow(async () => { throw new TypeError("connection dropped"); }, forbidden);
  await afterLost.submit();
  assert.equal(afterLost.posted.length, 1);
  assert.equal(afterLost.browser.localStorage.getItem("pdpp.owner.signOut"), null);
  assert.match(host?.textContent ?? "", /Couldn.t sign out/);
});

test("a 403 when an unnamed view is read is not a sign-out either", async () => {
  const flow = mountSignOutFlow(async () => new Response(null, { status: 204 }), async () => new Response(null, { status: 403 }), UNNAMED);
  await flow.submit();
  assert.equal(flow.posted.length, 0);
  assert.equal(flow.browser.localStorage.getItem("pdpp.owner.signOut"), null);
  assert.match(host?.textContent ?? "", /Couldn.t sign out/);
});

// Risk: the one retry was a native form submit, outside the deadlines and the message, so a stalled retry left the
// menu spinning.
test("a retry that gets no answer in time ends as a failure message with the button free again", async () => {
  const flow = mountSignOutFlow((signal, n) => (n === 1 ? Promise.resolve(new Response("oops", { status: 500 })) : never(signal, n)), sameSession);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await flow.submit(settleWithoutTimers);
    assert.equal(flow.posted.length, 2, "the retry was sent");
    assert.doesNotMatch(host?.textContent ?? "", /Couldn.t sign out/, "still waiting inside the deadline");
    assert.equal(host?.querySelector<HTMLButtonElement>('form button[type="submit"]')?.disabled, true);
    await act(async () => { mock.timers.tick(10_000); });
    await settleWithoutTimers();
    assert.match(host?.textContent ?? "", /Couldn.t sign out/);
    assert.equal(host?.querySelector<HTMLButtonElement>('form button[type="submit"]')?.disabled, false);
    assert.equal(flow.nativeSubmissions(), 0);
  } finally {
    mock.timers.reset();
  }
});

test("a retry the server refuses ends as a failure message and signs nothing out", async () => {
  const refused = mountSignOutFlow((_signal, n) => Promise.resolve(new Response("oops", { status: n === 1 ? 500 : 403 })), sameSession);
  await refused.submit();
  assert.equal(refused.posted.length, 2);
  assert.match(host?.textContent ?? "", /Couldn.t sign out/);
  assert.equal(refused.browser.localStorage.getItem("pdpp.owner.signOut"), null);
});

test("a sign-out the server answers as being for another session ends nothing and loads the page again", async () => {
  const flow = mountSignOutFlow(
    async () => Response.json({ error: { code: "session_changed" } }, { status: 409 }),
    sameSession
  );
  await flow.submit();
  assert.deepEqual(flow.checks, [], "the server already said which session it holds");
  assert.equal(flow.nativeSubmissions(), 0);
  assert.equal(flow.browser.localStorage.getItem("pdpp.owner.signOut"), null);
});

test("a sign-out that gets no answer in time is cut off, and the session is looked at", async () => {
  const flow = mountSignOutFlow(never, sameSession);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await flow.submit(settleWithoutTimers);
    assert.equal(flow.checks.length, 0, "still waiting inside the deadline");
    await act(async () => { mock.timers.tick(10_000); });
    await settleWithoutTimers();
    assert.equal(flow.checks.length, 1, "the deadline passed, so the session was looked at");
    assert.equal(flow.nativeSubmissions(), 0);
    assert.equal(flow.posted.length, 2);
    assert.match(flow.posted[1] ?? "", /session_ref=ref-maya-1/);
  } finally {
    mock.timers.reset();
  }
});

test("a session check that gets no answer in time ends as not known, and nothing is sent again", async () => {
  const flow = mountSignOutFlow(async () => { throw new TypeError("connection dropped"); }, never);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await flow.submit(settleWithoutTimers);
    assert.equal(flow.checks.length, 1);
    assert.match(host?.textContent ?? "", /Sign out/);
    assert.doesNotMatch(host?.textContent ?? "", /Couldn.t sign out/, "still waiting inside the deadline");
    await act(async () => { mock.timers.tick(5000); });
    await settleWithoutTimers();
    assert.equal(flow.nativeSubmissions(), 0);
    assert.match(host?.textContent ?? "", /Couldn.t sign out/);
    assert.equal(host?.querySelector<HTMLButtonElement>('form button[type="submit"]')?.disabled, false, "it can be tried again");
  } finally {
    mock.timers.reset();
  }
});
