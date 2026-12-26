// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { addSourceBlockCopy, browserSetupBlock } from "./connect-copy.ts";
import { AccountNameField, CannotBeAddedHere, ConnectTask } from "./connect-parts.tsx";

Object.assign(globalThis, { React });

test("a service with a blocked browser shows one reason and a way back to the picker", () => {
  const html = renderToStaticMarkup(<CannotBeAddedHere block={browserSetupBlock("Example", "host_requirement_unmet")} connectorKey="example" name="Example" />);
  assert.match(html, /<h1[^>]*>.*Example/);
  assert.match(html, /This server can’t open the browser Example needs\./);
  assert.match(html, /href="\/data-sources\/add"[^>]*>Choose another data source/);
  assert.doesNotMatch(html, />Check again</);
});

test("a connector this version cannot run is not said to have a sign-in problem", () => {
  const html = renderToStaticMarkup(<CannotBeAddedHere block={browserSetupBlock("Example", "not_supported")} connectorKey="example" name="Example" />);
  assert.match(html, /This version of DataConnect can’t add Example\./);
  assert.doesNotMatch(html, /browser sign-in|>Check again</);
});

test("an unchecked service gives one verdict with a real check action", () => {
  const html = renderToStaticMarkup(
    <AppRouterContext.Provider value={{ refresh() {} } as never}>
      <CannotBeAddedHere block={addSourceBlockCopy("Example", "unchecked")} connectorKey="example" name="Example" />
    </AppRouterContext.Provider>,
  );
  assert.match(html, /Couldn’t check whether Example can be added\./);
  assert.doesNotMatch(html, /browser session/);
  assert.match(html, /<button[^>]*>Check again<\/button>/);
});

test("a browser setup waiting for the catalog shows progress and starts without a retry click", () => {
  const html = renderToStaticMarkup(
    <AppRouterContext.Provider value={{ refresh() {} } as never}>
      <CannotBeAddedHere block={browserSetupBlock("Example", "catalog_loading")} connectorKey="example" name="Example" />
    </AppRouterContext.Provider>,
  );
  assert.match(html, /role="status">Checking whether Example can be added…/);
  assert.doesNotMatch(html, /Couldn’t check|>Check again</);
});

test("the trail of a Connect page ends with the page itself", () => {
  const html = renderToStaticMarkup(<ConnectTask connectorKey="steam" icon={null} name="Steam" />);
  const trail = html.match(/<nav[^>]*>[\s\S]*?<\/nav>/)?.[0] ?? "";
  assert.match(trail, /Add a data source<\/a>/);
  assert.match(trail, /Connect Steam<\/span>/);
});

test("unavailable sign-in options show retry instead of an incomplete form", async () => {
  const { SignInConnectBody } = await import("./connect-bodies.tsx");
  const html = renderToStaticMarkup(<SignInConnectBody canConnect capture={null} captureUnavailable service={{ accounts: [], connectorKey: "github", icon: null, name: "GitHub", tier: null }} />);
  assert.match(html, /Sign-in options could not be loaded/);
  assert.match(html, /Try again/);
  assert.doesNotMatch(html, /<form/);
});

test("missing sign-in storage shows whom to ask unless the server says this person runs it", () => {
  const render = (admin: boolean) => renderToStaticMarkup(
    <AppRouterContext.Provider value={{ refresh() {} } as never}>
      <CannotBeAddedHere block={addSourceBlockCopy("Example", "sign-in-storage", [], admin)} connectorKey="example" name="Example" />
    </AppRouterContext.Provider>,
  );
  assert.match(render(false), /store sign-in details yet\. Ask an admin\./);
  assert.doesNotMatch(render(false), /Open setup guide/);
  assert.match(render(true), /Open setup guide/);
});

test("the name box offers its example as an example, never as a name that looks typed", () => {
  const html = renderToStaticMarkup(<AccountNameField accounts={[{ connectionId: "cin_a", displayName: "Steam" }]} fieldName="display_name" name="Steam" />);
  assert.match(html, /placeholder="For example: Steam, work"/);
  assert.doesNotMatch(html, /value=/);
});
