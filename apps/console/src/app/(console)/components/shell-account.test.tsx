// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SAVED_VIEWS_STORAGE_KEY, savedViewsStorageKey } from "../explore/explore-saved-views.ts";
import { useOwnerPreferencesScope } from "./owner-account-context.ts";
import { OwnerAccountGate, OwnerAccountProvider, OwnerAccountScopeBoundary, ShellAccountDrawerAction, ShellAccountFooter, ShellAccountHeader } from "./shell-account.tsx";
import { OWNER_ACCOUNT_RECHECK_EVENT } from "./owner-account-recheck.ts";

// The shared UI package is compiled outside this app's tsconfig, so its JSX reads a global React.
Object.assign(globalThis, { React });

let dom: JSDOM | undefined;
let root: Root | undefined;
let host: HTMLDivElement | undefined;
let previousFetch: typeof globalThis.fetch;
let previousGlobals = new Map<string, PropertyDescriptor | undefined>();

function PreferenceScopeProbe() {
  return <output>{useOwnerPreferencesScope()}</output>;
}

function mount(fetcher: typeof fetch, onSessionChange?: () => void, scope: { kind: "open" | "signed"; preferencesScope: string } | null = { kind: "signed", preferencesScope: "scope-maya" }, answer: unknown = null, prepare?: (window: JSDOM["window"]) => void) {
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
  prepare?.(dom.window);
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
  draw(scope, answer, onSessionChange);
  return dom.window;
}

function draw(scope: { kind: "open" | "signed"; preferencesScope: string } | null, answer: unknown, onSessionChange?: () => void) {
  act(() => root?.render(
    <OwnerAccountScopeBoundary answer={answer} scope={scope}>
      <OwnerAccountProvider onSessionChange={onSessionChange}>
        <main className="rr-content">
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
    name: "Maya",
    csrfToken: null,
    preferencesScope: "scope-local",
  }), undefined, { kind: "open", preferencesScope: "scope-local" });
  await flush();
  assert.equal(host?.querySelector("output")?.textContent, "open:scope-local");
  assert.match(host?.textContent ?? "", /Maya/);
  assert.equal(host?.querySelector("details"), null);
  assert.equal(host?.querySelector("form"), null);
});

const mayaAnswer = { object: "owner_account", name: "Maya", csrfToken: "token-1", preferencesScope: "scope-maya", sessionRef: "session-maya" };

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

test("the account menu shows the signed-in person's name", async () => {
  mount(async () => Response.json(mayaAnswer));
  await flush();
  assert.deepEqual([...(host?.querySelectorAll("summary") ?? [])].map(summary => summary.querySelector("[data-account-name]")?.textContent), ["Maya", "Maya"]);
  assert.deepEqual([...(host?.querySelectorAll("summary [data-person-initials]") ?? [])].map(mark => mark.textContent), ["M", "M"]);
});

test("the account menu shows the signed-in person's picture when one is stored", async () => {
  mount(async () => Response.json({ ...mayaAnswer, personId: "maya", hasPicture: true }));
  await flush();
  const imgs = [...(host?.querySelectorAll("summary img") ?? [])];
  assert.equal(imgs.length, 2);
  assert.ok(imgs.every((img) => img.getAttribute("alt") === "Maya" && img.getAttribute("src") === "/owner/people/maya/picture"));
  await act(async () => imgs.forEach(img => img.dispatchEvent(new window.Event("error"))));
  assert.equal(host?.querySelectorAll("summary img").length, 0);
  assert.deepEqual([...(host?.querySelectorAll("summary [data-person-initials]") ?? [])].map(mark => mark.textContent), ["M", "M"]);
});

test("the account menu reads Account for a signed-in person who has not chosen a name", async () => {
  mount(async () => Response.json({ ...mayaAnswer, name: null }));
  await flush();
  assert.match(host?.textContent ?? "", /Home content/);
  assert.deepEqual([...(host?.querySelectorAll("summary") ?? [])].map(summary => summary.querySelector("[data-account-name]")?.textContent), ["Account", "Account"]);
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

test("a page opened without a CSRF cookie stays drawn through every refresh of its data", async () => {
  // The page has no starting account, so its first check is a foreground one. Each refresh then hands down
  // the same scope as a new object, which is not a reason to check from the start and take the page away.
  let requests = 0;
  mount((async () => {
    requests += 1;
    return Response.json(mayaAnswer);
  }) as typeof fetch);
  await flush();
  const drawn = host?.querySelector("h1");
  assert.ok(drawn);
  for (let refresh = 0; refresh < 3; refresh += 1) {
    draw({ kind: "signed", preferencesScope: "scope-maya" }, mayaAnswer);
    assert.equal(host?.querySelector("h1"), drawn, "the page is still there, not drawn again");
    await flush();
  }
  assert.equal(host?.querySelector("h1"), drawn);
  assert.equal(requests, 1);
});

test("a refresh that names another account still takes the page away", async () => {
  let changed = 0;
  mount((async () => Response.json(mayaAnswer)) as typeof fetch, () => { changed += 1; });
  await flush();
  assert.match(host?.textContent ?? "", /Home content/);
  draw({ kind: "signed", preferencesScope: "scope-noor" }, null, () => { changed += 1; });
  assert.doesNotMatch(host?.textContent ?? "", /Home content/);
  await flush();
  assert.doesNotMatch(host?.textContent ?? "", /Home content/);
  assert.equal(changed, 1);
});

test("a page taken away while its tab slept comes back at the place it was read", async () => {
  const browser = mount((async () => Response.json(mayaAnswer)) as typeof fetch);
  await flush();
  const content = host?.querySelector("main");
  assert.ok(content);
  act(() => {
    content.scrollTop = 640;
    content.dispatchEvent(new browser.Event("scroll"));
  });
  changeVisibility("hidden");
  act(() => { document.dispatchEvent(new Event("freeze")); });
  assert.doesNotMatch(host?.textContent ?? "", /Home content/);
  // A browser moves a content area that became short to its top, and says so.
  act(() => {
    content.scrollTop = 0;
    content.dispatchEvent(new browser.Event("scroll"));
  });
  changeVisibility("visible");
  await flush();
  assert.match(host?.textContent ?? "", /Home content/);
  assert.equal(content.scrollTop, 640);
});

test("a page reached while the account was checked starts at its own top", async () => {
  const browser = mount((async () => Response.json(mayaAnswer)) as typeof fetch);
  await flush();
  const content = host?.querySelector("main");
  assert.ok(content);
  act(() => {
    content.scrollTop = 640;
    content.dispatchEvent(new browser.Event("scroll"));
  });
  changeVisibility("hidden");
  act(() => { document.dispatchEvent(new Event("freeze")); });
  content.scrollTop = 0;
  browser.history.pushState(null, "", "/another-page");
  changeVisibility("visible");
  await flush();
  assert.match(host?.textContent ?? "", /Home content/);
  assert.equal(content.scrollTop, 0);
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

test("clears on pagehide and freeze, deduplicates history restore, and refreshes on return", async () => {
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
  act(() => document.dispatchEvent(new Event("freeze")));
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

for (const stalls of ["request", "response body"] as const) {
  test(`a stalled account ${stalls} clears the old page and lets focus retry`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let release: (() => void) | undefined;
    let bodyReads = 0;
    const signals: Array<AbortSignal | null | undefined> = [];
    const browser = mount(async (_input, init) => {
      signals.push(init?.signal);
      if (signals.length !== 2) return Response.json(mayaAnswer);
      if (stalls === "request") {
        return new Promise<Response>(resolve => {
          release = () => resolve(new Response(null, { status: 401 }));
        });
      }
      const response = Response.json(mayaAnswer);
      Object.defineProperty(response, "json", { value: () => {
        bodyReads += 1;
        return new Promise<unknown>(resolve => {
          release = () => resolve(null);
        });
      } });
      return response;
    }, undefined, undefined, mayaAnswer);
    await act(async () => {});

    changeVisibility("hidden");
    changeVisibility("visible");
    await act(async () => {});
    assert.equal(signals.length, 2);
    assert.equal(bodyReads, stalls === "response body" ? 1 : 0);
    assert.ok(release);
    assert.match(host?.textContent ?? "", /Home content/);
    assert.equal(signals[1]?.aborted, false);

    await act(async () => { t.mock.timers.tick(4_999); });
    assert.match(host?.textContent ?? "", /Home content/);
    await act(async () => { t.mock.timers.tick(1); });
    assert.equal(signals[1]?.aborted, true);
    assert.doesNotMatch(host?.textContent ?? "", /Home content|Maya/);
    assert.match(host?.textContent ?? "", /Your session could not be verified/);

    await act(async () => { browser.dispatchEvent(new browser.Event("focus")); });
    assert.equal(signals.length, 3);
    assert.match(host?.textContent ?? "", /Home content/);
    await act(async () => { release?.(); });
    assert.match(host?.textContent ?? "", /Home content/, "a retired check cannot overwrite a newer answer");
  });
}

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

  const confirmedHeading = host?.querySelector("h1");
  assert.ok(confirmedHeading);
  changeVisibility("hidden");
  assert.equal(host?.querySelector("h1"), confirmedHeading, "ordinary hiding preserves the verified page");
  changeVisibility("visible");
  assert.equal(host?.querySelector("h1"), confirmedHeading, "the same page stays mounted while the recheck is pending");
  assert.equal(requests.length, 2);
  await act(async () => releases[1]?.(new Response(JSON.stringify({ object: "owner_account", name: "Nina", csrfToken: "token-b", preferencesScope: "scope-maya" }), { status: 200 })));

  assert.equal(sessionChanges, 1);
  assert.doesNotMatch(host?.textContent ?? "", /Maya|Nina|Home content/);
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

test("confirmed browser sign-out clears the ownerless Explore key and lets Home offer notifications again", async () => {
  let logoutPosts = 0;
  const browser = mount(async (input, request) => {
    if (String(input).endsWith("/owner/logout")) {
      assert.equal(request?.method, "POST");
      logoutPosts += 1;
      return new Response(null, { status: 204 });
    }
    return Response.json(mayaAnswer);
  });
  await flush();
  const form = host?.querySelector("form");
  assert.ok(form);
  const a = savedViewsStorageKey("person:scope-maya");
  const b = savedViewsStorageKey("person:scope-nina");
  browser.localStorage.setItem(SAVED_VIEWS_STORAGE_KEY, "legacy-private");
  browser.localStorage.setItem(a, "maya-private");
  browser.localStorage.setItem(b, "nina-private");
  browser.localStorage.setItem("unrelated", "preference");
  browser.localStorage.setItem("pdpp-saw-sync-notification-offer", "1");
  act(() => form.dispatchEvent(new browser.Event("submit", { bubbles: true, cancelable: true })));
  await flush();
  assert.equal(logoutPosts, 1);
  assert.equal(browser.localStorage.getItem("pdpp-saw-sync-notification-offer"), null);
  assert.equal(browser.localStorage.getItem(SAVED_VIEWS_STORAGE_KEY), null);
  assert.equal(browser.localStorage.getItem(a), "maya-private");
  assert.equal(browser.localStorage.getItem(b), "nina-private");
  assert.equal(browser.localStorage.getItem("unrelated"), "preference");
});

test("every sign-out gives other open windows a new signal, also without crypto.randomUUID", async t => {
  // An own property hides the method.
  Object.defineProperty(crypto, "randomUUID", { configurable: true, value: undefined });
  t.after(() => Reflect.deleteProperty(crypto, "randomUUID"));
  const browser = mount(async input => String(input).endsWith("/owner/logout")
    ? new Response(null, { status: 204 })
    : Response.json(mayaAnswer));
  await flush();
  const signals: (string | null)[] = [];
  for (let signOut = 0; signOut < 2; signOut += 1) {
    const form = host?.querySelector("form");
    assert.ok(form);
    act(() => form.dispatchEvent(new browser.Event("submit", { bubbles: true, cancelable: true })));
    await flush();
    signals.push(browser.localStorage.getItem("pdpp.owner.signOut"));
    act(() => root?.unmount());
    root = createRoot(host as HTMLDivElement);
    draw({ kind: "signed", preferencesScope: "scope-maya" }, null);
    await flush();
  }
  assert.ok(signals[0]);
  // A browser tells other windows only when the stored value changes.
  assert.notEqual(signals[1], signals[0]);
});

test("an unconfirmed sign-out retains the form and saved preferences without posting again", async () => {
  let accountReads = 0;
  let posts = 0;
  let nativeSubmissions = 0;
  const browser = mount(async (input) => {
    if (String(input).endsWith("/owner/logout")) { posts += 1; return new Response(null, { status: 503 }); }
    accountReads += 1;
    return accountReads === 1 ? Response.json(mayaAnswer) : new Response(null, { status: 503 });
  });
  await flush();
  const form = host?.querySelector("form");
  assert.ok(form);
  browser.localStorage.setItem(SAVED_VIEWS_STORAGE_KEY, "keep-on-uncertainty");
  Object.defineProperty(form, "submit", { value: () => { nativeSubmissions += 1; } });
  act(() => form.dispatchEvent(new browser.Event("submit", { bubbles: true, cancelable: true })));
  await flush();
  assert.equal(posts, 1);
  assert.equal(accountReads, 2);
  assert.equal(nativeSubmissions, 0);
  assert.match(host?.querySelector('[role="alert"]')?.textContent ?? "", /try again/i);
  assert.equal(browser.localStorage.getItem("pdpp.owner.signOut"), null);
  assert.equal(browser.localStorage.getItem(SAVED_VIEWS_STORAGE_KEY), "keep-on-uncertainty");
  assert.equal(host?.querySelector("output")?.textContent, "person:scope-maya");
});

test("an interrupted sign-out retries once after checking that the same session is still signed in", async () => {
  const steps: string[] = [];
  const browser = mount(async (input, init) => {
    if (String(input).endsWith("/owner/logout")) {
      steps.push("post");
      assert.ok(init?.body instanceof URLSearchParams);
      assert.equal(init.body.get("session_ref"), mayaAnswer.sessionRef);
      if (steps.filter(step => step === "post").length === 1) throw new Error("fixture interrupted");
      return new Response(null, { status: 204 });
    }
    steps.push("read");
    return Response.json(mayaAnswer);
  });
  await flush();
  const form = host?.querySelector("form");
  assert.ok(form);
  act(() => form.dispatchEvent(new browser.Event("submit", { bubbles: true, cancelable: true })));
  await flush();
  assert.deepEqual(steps, ["read", "post", "read", "post"]);
});

test("a verified account keeps the mounted page while tab return and focus recheck it", async () => {
  const replies: Array<(response: Response) => void> = [];
  const browser = mount(() => new Promise<Response>(resolve => replies.push(resolve)), undefined, undefined, mayaAnswer);
  await act(async () => replies.shift()?.(Response.json(mayaAnswer)));
  const heading = host?.querySelector("h1");
  assert.ok(heading);
  changeVisibility("hidden");
  changeVisibility("visible");
  act(() => browser.dispatchEvent(new browser.Event("focus")));
  assert.equal(replies.length, 1);
  assert.equal(host?.querySelector("h1"), heading);
  await act(async () => replies.shift()?.(Response.json(mayaAnswer)));
  assert.equal(host?.querySelector("h1"), heading);
});

test("a recheck asked for while a read is stalled still runs when that read times out", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const replies: Array<(response: Response) => void> = [];
  const browser = mount(() => new Promise<Response>(resolve => replies.push(resolve)), undefined, undefined, mayaAnswer);
  await act(async () => replies.shift()?.(Response.json(mayaAnswer)));
  act(() => browser.dispatchEvent(new browser.Event("focus")));
  assert.equal(replies.length, 1, "set-up: a read is out and stalls");
  // A page saves a new name and asks the menu to read the account again while that read is out.
  act(() => browser.dispatchEvent(new browser.Event(OWNER_ACCOUNT_RECHECK_EVENT)));
  assert.equal(replies.length, 1, "the recheck waits for the read that is out");
  await act(async () => { t.mock.timers.tick(5_000); });
  assert.equal(replies.length, 2, "when the stalled read times out, the recheck makes its own read");
  await act(async () => replies[1]?.(Response.json({ ...mayaAnswer, name: "Maya Lee" })));
  assert.match(host?.textContent ?? "", /Maya Lee/);
});

test("an unusable preference scope waits for retry instead of reloading", async () => {
  let changes = 0;
  mount(async () => Response.json({ ...mayaAnswer, preferencesScope: "" }), () => { changes += 1; });
  await flush();
  assert.equal(changes, 0);
  assert.match(host?.textContent ?? "", /Your session could not be verified/);
  assert.ok(host?.querySelector('button[type="button"]'));
  assert.equal(host?.querySelector("h1"), null);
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

test("a background recheck that finds sign-out clears the previous account", async () => {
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
  const confirmedHeading = host?.querySelector("h1");
  assert.ok(confirmedHeading);
  changeVisibility("hidden");
  assert.equal(host?.querySelector("h1"), confirmedHeading, "ordinary hiding preserves the verified page");
  changeVisibility("visible");
  assert.equal(host?.querySelector("h1"), confirmedHeading, "the same page stays mounted while the recheck is pending");
  await flush();
  assert.equal(sessionChanges, 1);
  assert.equal(host?.querySelector("form"), null);
  assert.doesNotMatch(host?.textContent ?? "", /Maya|Home content/);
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

test("a new name asked for while a read is on its way is read again after that read", async () => {
  const replies: Array<(response: Response) => void> = [];
  const browser = mount(() => new Promise<Response>(resolve => replies.push(resolve)), undefined, undefined, mayaAnswer);
  await act(async () => replies.shift()?.(Response.json(mayaAnswer)));
  // A focus check starts before the name is saved, so its answer carries the old name.
  act(() => browser.dispatchEvent(new browser.Event("focus")));
  assert.equal(replies.length, 1);
  act(() => browser.dispatchEvent(new browser.Event(OWNER_ACCOUNT_RECHECK_EVENT)));
  assert.equal(replies.length, 1, "one read at a time");
  await act(async () => replies.shift()?.(Response.json(mayaAnswer)));
  assert.equal(replies.length, 1, "the asked-for read starts once the earlier one ends");
  await act(async () => replies.shift()?.(Response.json({ ...mayaAnswer, name: "Maya Lopez" })));
  assert.deepEqual([...(host?.querySelectorAll("summary") ?? [])].map(summary => summary.querySelector("[data-account-name]")?.textContent), ["Maya Lopez", "Maya Lopez"]);
  assert.equal(replies.length, 0);
});

test("while the session is still being checked there is no Try again; a failed check offers one as a shared button", async () => {
  let answer!: (response: Response) => void;
  mount(() => new Promise<Response>((resolve) => { answer = resolve; }));
  assert.match(host?.textContent ?? "", /Checking your session/);
  assert.equal(host?.querySelector("button"), null, "nothing has failed, so there is nothing to retry");
  assert.doesNotMatch(host?.textContent ?? "", /Try again/);
  await act(async () => { answer(Response.json({ ...mayaAnswer, preferencesScope: "" })); });
  await flush();
  assert.match(host?.textContent ?? "", /Your session could not be verified/);
  const retry = host?.querySelector("button");
  assert.equal(retry?.textContent, "Try again");
  assert.equal(retry?.getAttribute("data-slot"), "button", "the shared Button, not a bare control");
  assert.ok(host?.querySelector(".border-destructive\\/30"), "inside the shared notice");
});

// jsdom has no layout: give each name box 100 px and each character on show 10 px, so "fits" is decided by the page's own measuring.
function tenPixelsACharacter(window: JSDOM["window"]) {
  Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { configurable: true, get() { return 100; } });
  Object.defineProperty(window.HTMLElement.prototype, "scrollWidth", { configurable: true, get() { return (this.textContent?.length ?? 0) * 10; } });
}

for (const [name, shown] of [
  ["Maya R", "Maya R"],
  ["Maya Rivera", "Maya"],
  ["Maya", "Maya"],
  ["Maya Rivera-Castellanos", "Maya"],
] as const) {
  test(`the header shows ${name} as ${shown}, never with dots`, async () => {
    mount(async () => Response.json({ ...mayaAnswer, name }), undefined, { kind: "signed", preferencesScope: "scope-maya" }, { ...mayaAnswer, name }, tenPixelsACharacter);
    await flush();
    const summary = host?.querySelector('aside[aria-label="Mobile account"] summary');
    assert.ok(summary, "the account control is drawn");
    const text = summary.querySelector("[data-account-name]")?.textContent;
    assert.equal(text, shown);
    // Cut or not, the control is still named by the whole name.
    const label = summary.querySelector("[aria-label]")?.getAttribute("aria-label");
    assert.equal(label ?? text, name);
    assert.doesNotMatch(text ?? "", /[….]/u);
  });
}

test("the header name follows the window: whole when wide, first name once narrowed, whole again when widened", async () => {
  let room = 200;
  const window = mount(async () => Response.json({ ...mayaAnswer, name: "Maya Rivera" }), undefined, { kind: "signed", preferencesScope: "scope-maya" }, { ...mayaAnswer, name: "Maya Rivera" }, win => {
    Object.defineProperty(win.HTMLElement.prototype, "clientWidth", { configurable: true, get() { return room; } });
    Object.defineProperty(win.HTMLElement.prototype, "scrollWidth", { configurable: true, get() { return (this.textContent?.length ?? 0) * 10; } });
  });
  await flush();
  const shown = () => host?.querySelector('aside[aria-label="Mobile account"] summary [data-account-name]')?.textContent;
  assert.equal(shown(), "Maya Rivera", "the whole name fits in 200 px");
  const resizeTo = async (width: number) => {
    room = width;
    await act(async () => { window.dispatchEvent(new window.Event("resize")); });
  };
  await resizeTo(100);
  assert.equal(shown(), "Maya", "narrowed to 100 px the name that fitted is measured again and gives way to the first name");
  await resizeTo(200);
  assert.equal(shown(), "Maya Rivera", "widened again, the whole name comes back");
});

test("the header name is measured again when a font arrives after first paint", async () => {
  let pixelsACharacter = 10;
  let fontsArrived: () => void = () => undefined;
  mount(async () => Response.json({ ...mayaAnswer, name: "Maya Rivera" }), undefined, { kind: "signed", preferencesScope: "scope-maya" }, { ...mayaAnswer, name: "Maya Rivera" }, win => {
    Object.defineProperty(win.HTMLElement.prototype, "clientWidth", { configurable: true, get() { return 100; } });
    Object.defineProperty(win.HTMLElement.prototype, "scrollWidth", { configurable: true, get() { return (this.textContent?.length ?? 0) * pixelsACharacter; } });
    Object.defineProperty(win.document, "fonts", { configurable: true, value: { ready: new Promise<void>(resolve => { fontsArrived = resolve; }) } });
  });
  await flush();
  const shown = () => host?.querySelector('aside[aria-label="Mobile account"] summary [data-account-name]')?.textContent;
  assert.equal(shown(), "Maya", "in the fallback font the whole name (110 px) does not fit in 100 px");
  pixelsACharacter = 8; // the real font is narrower: the whole name is 88 px
  await act(async () => { fontsArrived(); });
  assert.equal(shown(), "Maya Rivera", "once the font is in, the whole name fits and comes back");
});
