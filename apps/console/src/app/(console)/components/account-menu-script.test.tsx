// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import React, { act, Suspense, use } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToPipeableStream } from "react-dom/server";
import { AccountMenuScript } from "./account-menu-script.tsx";
import { OwnerAccountProvider, OwnerAccountScopeBoundary, ShellAccountFooter, ShellAccountHeader } from "./shell-account.tsx";

// The shared UI package is compiled outside this app's tsconfig, so its JSX reads a global React.
Object.assign(globalThis, { React });

const answer = { object: "owner_account", name: "Maya", csrfToken: "token-1", preferencesScope: "scope-maya", sessionRef: "session-maya" };
const scope = { kind: "signed", preferencesScope: "scope-maya" } as const;

/** What a page and its loading state each mount: their own account provider and their own two menus. */
function Shell({ words }: { words: string }) {
  return <OwnerAccountProvider>
    <aside><ShellAccountFooter /></aside>
    <header><ShellAccountHeader /></header>
    <h1>{words}</h1>
  </OwnerAccountProvider>;
}

function Sources({ ready }: { ready: Promise<unknown> }) {
  use(ready);
  return <Shell words="Sources" />;
}

function Document({ ready }: { ready: Promise<unknown> }) {
  return <html lang="en"><head /><body>
    <AccountMenuScript />
    <OwnerAccountScopeBoundary answer={answer} scope={scope}>
      <Suspense fallback={<Shell words="Loading" />}><Sources ready={ready} /></Suspense>
    </OwnerAccountScopeBoundary>
  </body></html>;
}

const sidebar = (dom: JSDOM) => dom.window.document.querySelector<HTMLDetailsElement>("aside details");
const header = (dom: JSDOM) => dom.window.document.querySelector<HTMLDetailsElement>("header details");
const title = (dom: JSDOM) => dom.window.document.querySelector("h1")?.textContent;

/** Gives React the document it needs, for as long as `run` takes. */
async function inBrowser(dom: JSDOM, run: () => Promise<void>) {
  const values: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true, fetch: async () => Response.json(answer),
  };
  const before = new Map(Object.keys(values).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(values)) Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
  try {
    await run();
  } finally {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
}

test("a menu opened on a page that is still arriving stays open when the page is there, and React keeps it open", async () => {
  let arrive = () => {};
  const ready = new Promise<void>(resolve => { arrive = resolve; });
  const sent = new PassThrough();
  const stream = renderToPipeableStream(<Document ready={ready} />, { onShellReady: () => stream.pipe(sent) });
  const loading = String(await new Promise<Buffer>(resolve => sent.once("data", resolve)));
  const dom = new JSDOM(loading, { pretendToBeVisual: true, runScripts: "dangerously", url: "http://localhost/sources" });
  assert.equal(title(dom), "Loading");
  sidebar(dom)?.querySelector("summary")?.click();
  assert.equal(sidebar(dom)?.open, true);

  // The rest of the document: the page, and React's own script that puts it in place of the loading state.
  const rest: Buffer[] = [];
  sent.on("data", chunk => rest.push(chunk));
  const ended = new Promise(resolve => sent.once("end", resolve));
  arrive();
  await ended;
  const { document } = dom.window;
  const arriving = document.createElement("template");
  arriving.innerHTML = Buffer.concat(rest).toString();
  for (const inert of arriving.content.querySelectorAll("script")) {
    const script = document.createElement("script");
    script.textContent = inert.textContent;
    inert.replaceWith(script);
  }
  document.body.append(arriving.content);
  for (let waited = 0; title(dom) !== "Sources" && waited < 100; waited += 1) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(title(dom), "Sources");
  assert.equal(sidebar(dom)?.open, true, "the menu the person opened");
  assert.equal(header(dom)?.open, false, "the other menu, which nobody opened");

  const problems: unknown[] = [];
  let root: Root | undefined;
  await inBrowser(dom, async () => {
    await act(async () => { root = hydrateRoot(document, <Document ready={ready} />, { onRecoverableError: error => problems.push(error) }); });
    assert.deepEqual(problems, []);
    assert.equal(sidebar(dom)?.open, true);
    await act(async () => root?.unmount());
  });
  dom.window.close();
});

test("a menu opened while the next page loads stays open there, and going to another page closes it", async () => {
  const dom = new JSDOM("<!doctype html><body><div id=root></div></body>", { runScripts: "dangerously", url: "http://localhost/sources" });
  const { document, history } = dom.window;
  const script = document.createElement("script");
  script.textContent = AccountMenuScript().props.dangerouslySetInnerHTML.__html;
  document.body.append(script);
  await inBrowser(dom, async () => {
    const root = createRoot(document.getElementById("root") as HTMLElement);
    const show = (words: string) => act(async () => root.render(
      <OwnerAccountScopeBoundary answer={answer} scope={scope}><Shell key={words} words={words} /></OwnerAccountScopeBoundary>
    ));
    await show("Loading");
    header(dom)?.querySelector("summary")?.click();
    await show("Sources");
    assert.equal(title(dom), "Sources");
    assert.equal(header(dom)?.open, true);
    assert.equal(sidebar(dom)?.open, false);

    header(dom)?.querySelector("summary")?.click();
    await show("Sources, drawn again");
    assert.equal(header(dom)?.open, false, "a menu the person closed stays closed");

    header(dom)?.querySelector("summary")?.click();
    history.pushState(null, "", "/explore");
    await show("Explore");
    assert.equal(header(dom)?.open, false);
    await act(async () => root.unmount());
  });
  dom.window.close();
});

test("every page is sent with the script", async () => {
  assert.match(await readFile(new URL("../../layout.tsx", import.meta.url), "utf8"), /<AccountMenuScript \/>/);
});
