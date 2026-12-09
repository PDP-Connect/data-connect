// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

const openResource = mock.fn(async () => true);
mock.module(new URL("../../../../../../src/lib/open-resource.ts", import.meta.url).href, {
  namedExports: { openResource },
});

test("opening a record's web link hands the complete address to the shared opener", async () => {
  const dom = new JSDOM("<!doctype html><body><main></main></body>");
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const { RecordWebLink } = await import("./record-web-link.tsx");
  const host = "workshops.example.test";
  const href = `https://${host}/channel?source=export#details`;
  const container = dom.window.document.querySelector("main")!;
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(React.createElement(RecordWebLink, { href, host })));
    const link = container.querySelector("a");
    assert.equal(link?.textContent, host);
    assert.equal(link?.getAttribute("href"), href);
    link?.click();
    assert.equal(openResource.mock.callCount(), 1);
    assert.deepEqual(openResource.mock.calls[0]?.arguments, [href, { kind: "external-url", newTab: false }]);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});
