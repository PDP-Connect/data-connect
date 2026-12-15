// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// RAISE-RULES 5: deleting a saved view asks once and names what will happen.
// Explore brief decision 3: a selected data source row carries a check.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { within } from "@testing-library/react";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { OwnerAccountContext, type OwnerAccount } from "../components/owner-account-context.ts";
import { SAVED_VIEWS_STORAGE_KEY, savedViewsStorageKey } from "./explore-saved-views.ts";

// The canvas import graph reaches `server-only`, which throws outside a server bundle.
mock.module("server-only", { namedExports: {} });
// Components compiled for Next's automatic runtime expect a global React here.
(globalThis as Record<string, unknown>).React = React;

const VIEW_HREF = "/explore?q=lunch";
const FIRST_ACCOUNT = { name: "Maya", csrfToken: "csrf-maya", preferencesScope: "scope-maya" };
const FIRST_STORAGE_KEY = savedViewsStorageKey("person:scope-maya");

async function mountSavedViews() {
  const dom = new JSDOM("<!doctype html><div id=root></div>", { url: `http://localhost${VIEW_HREF}` });
  const globals = globalThis as Record<string, unknown>;
  globals.window = dom.window;
  globals.document = dom.window.document;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.localStorage.setItem(FIRST_STORAGE_KEY, JSON.stringify([{ href: VIEW_HREF, id: "v1", name: "Lunch" }]));
  const { SavedViewTabs } = await import("./explore-canvas.tsx");
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  async function render(account: OwnerAccount | null, demo = false) {
    await act(async () => {
      root.render(createElement(OwnerAccountContext.Provider, { value: account },
        createElement(SavedViewTabs, { allHref: "/explore", currentHref: VIEW_HREF, demo, onNavigate: () => undefined }),
      ));
    });
  }
  await render(FIRST_ACCOUNT);
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label);
  const stored = () => JSON.parse(dom.window.localStorage.getItem(FIRST_STORAGE_KEY) ?? "[]") as unknown[];
  return { button, container, render, root, storage: dom.window.localStorage, stored };
}

test("saved view Delete asks first; Cancel keeps the view, Delete view removes it", async () => {
  const { button, container, root, stored } = await mountSavedViews();

  await act(async () => button("Delete saved view Lunch")?.click());
  assert.equal(stored().length, 1, "the first press only asks");
  assert.match(container.textContent ?? "", /This removes the saved view “Lunch” from this browser\./);

  await act(async () => button("Cancel")?.click());
  assert.equal(stored().length, 1);
  assert.ok(button("Delete saved view Lunch"), "Cancel returns to the plain Delete button");

  await act(async () => button("Delete saved view Lunch")?.click());
  await act(async () => button("Delete view")?.click());
  assert.equal(stored().length, 0);

  await act(async () => root.unmount());
});

test("saved views wait for a confirmed scope and follow that person", async () => {
  const { container, render, root, storage } = await mountSavedViews();
  const secondKey = savedViewsStorageKey("person:scope-nina");
  const legacy = JSON.stringify([{ href: "/explore?q=old", id: "legacy", name: "Ownerless view" }]);
  storage.setItem(secondKey, JSON.stringify([{ href: "/explore?q=trip", id: "trip", name: "Trip" }]));
  storage.setItem(SAVED_VIEWS_STORAGE_KEY, legacy);
  storage.setItem("other-preference", "retained");

  assert.ok(container.querySelector(`option[value="${VIEW_HREF}"]`));
  await render(null);
  assert.equal(container.querySelector("select"), null);
  assert.equal(container.textContent, "");

  await render({ name: "Nina", csrfToken: "csrf-nina", preferencesScope: "scope-nina" });
  assert.ok(container.querySelector('option[value="/explore?q=trip"]'));
  assert.equal(container.querySelector(`option[value="${VIEW_HREF}"]`), null);
  assert.doesNotMatch(container.textContent ?? "", /Lunch|Ownerless view/);

  await render(FIRST_ACCOUNT);
  assert.ok(container.querySelector(`option[value="${VIEW_HREF}"]`));
  assert.doesNotMatch(container.textContent ?? "", /Trip|Ownerless view/);
  await render({ name: null, csrfToken: null, preferencesScope: "scope-maya" });
  assert.equal(container.querySelector("select"), null, "the open install has its own namespace");
  await render(FIRST_ACCOUNT, true);
  assert.equal(container.querySelector("select"), null, "demo does not read personal saved views");
  assert.equal(storage.getItem("other-preference"), "retained");
  assert.equal(storage.getItem(SAVED_VIEWS_STORAGE_KEY), legacy);
  await act(async () => root.unmount());
});

test("a selected data source row shows a check; an unselected one does not", async () => {
  const { FacetRow } = await import("./explore-canvas.tsx");
  const row = (on: boolean) =>
    renderToStaticMarkup(
      createElement(FacetRow, { count: 3, excluded: false, label: "Mail", on, onToggle: () => undefined, onToggleExclude: () => undefined })
    );
  assert.match(row(true), /rr-x-facet__check">✓</);
  assert.doesNotMatch(row(false), /✓/);
});

test("real Explore source and kind buttons say each name once, with the account and count", async () => {
  const { ConnectionFacets } = await import("./explore-canvas.tsx");
  const label = "A Very Long Account Name That Would End In An Ellipsis";
  const displayName = "A Very Long Account Name · That Would End In An Ellipsis";
  const connection = { connectionId: "mail-work", connectorId: "gmail", displayName, streams: ["messages"] };
  const dom = new JSDOM("<!doctype html><div id=root></div>", { url: "http://localhost/explore" });
  const globals = globalThis as Record<string, unknown>;
  const old = [globals.window, globals.document, globals.IS_REACT_ACT_ENVIRONMENT];
  globals.window = dom.window;
  globals.document = dom.window.document;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const el = dom.window.document.getElementById("root")!;
  const root = createRoot(el);
  let resolveTotal!: (count: number) => void;
  const kindTotal = new Promise<number>((resolve) => { resolveTotal = resolve; });
  const noop = () => undefined;
  try {
    await act(async () => root.render(createElement(ConnectionFacets, {
      connections: [connection],
      connectorIcons: {},
      groups: [{
        ...connection, loadedTotal: 3,
        streams: [{ stream: "messages", loadedCount: 3, selected: true, excluded: false }],
      }],
      selected: [connection.connectionId], excluded: [],
      sourceTotal: { connectionId: connection.connectionId, total: 3 },
      kindTotal,
      onToggle: noop, onToggleExclude: noop, onToggleStream: noop, onToggleExcludeStream: noop,
    })));
    const page = within(el);
    const source = page.getByRole("button", { name: `${label} 3` });
    assert.equal(source, el.querySelector("button.rr-x-facet"));
    assert.ok(source.querySelector(".pdpp-connector-icon"), "the real connector mark is present");
    await act(async () => page.getByRole("button", { name: `Show types of data for ${displayName}` }).click());
    const buttons = el.querySelectorAll("button.rr-x-facet");
    assert.equal(buttons.length, 2);
    assert.equal(page.getByRole("button", { name: "Messages Counting records" }), buttons[1]);
    await act(async () => { resolveTotal(7); });
    assert.equal(page.getByRole("button", { name: "Messages 7" }), buttons[1]);
  } finally {
    await act(async () => root.unmount());
    for (const [index, key] of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"].entries()) {
      if (old[index] === undefined) delete globals[key];
      else globals[key] = old[index];
    }
    dom.window.close();
  }
});
