// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CommandPaletteProvider } from "../components/command-palette.tsx";
import SourcesError from "../data-sources/error.tsx";
import SourcesNotFound from "../data-sources/not-found.tsx";

Object.assign(globalThis, { React });

function assertSourceNavigation(fallback: ReactElement, checkContent: (document: Document) => void) {
  const html = renderToStaticMarkup(createElement(CommandPaletteProvider, { children: fallback }));
  const { window } = new JSDOM(html);
  try {
    const { document } = window;
    assert.ok(document.querySelector('header button[aria-label="Open navigation"]'), "top bar keeps its navigation button");
    assert.ok(document.querySelector('nav[aria-label="Primary"] a[href="/data-sources"]'), "primary navigation includes Data sources");
    checkContent(document);
  } finally {
    window.close();
  }
}

test("the source error boundary keeps the top bar and primary navigation", () => {
  const error = Object.assign(new Error("Invalid request"), { status: 400 });
  assertSourceNavigation(createElement(SourcesError, { error, retry: () => undefined }), (document) => {
    assert.equal(document.querySelector("h1")?.textContent, "Data sources couldn't load.");
  });
});

test("a missing source keeps navigation and links back to Data sources", () => {
  assertSourceNavigation(createElement(SourcesNotFound), (document) => {
    assert.equal(document.querySelector("h1")?.textContent, "Page not found");
    assert.equal(document.querySelector('main a[href="/data-sources"]')?.textContent, "Back to Data sources");
  });
});
