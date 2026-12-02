// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

const redirect = Object.assign(Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
let failure: Error = redirect;
mock.module(new URL("./load-activity.ts", import.meta.url).href, { namedExports: { loadActivity: async () => { throw failure; } } });
mock.module(new URL("./load-earlier-activity.tsx", import.meta.url).href, { namedExports: { loadEarlierActivity: async () => null } });
mock.module(new URL("./activity-view.tsx", import.meta.url).href, { namedExports: { ActivityView: () => null } });
test("Activity preserves redirects and renders retry for ordinary read failures", async () => {
  const { default: Page } = await import("./page.tsx");
  await assert.rejects(Page({ searchParams: Promise.resolve({}) }), error => error === redirect);
  failure = Error("offline");
  const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
  assert.match(html, /Try again/);
});
