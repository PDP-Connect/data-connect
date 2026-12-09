// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import tailwindPostcss from "@tailwindcss/postcss";
import { chromium } from "playwright";
import postcss from "postcss";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "../../reference-implementation/vendor/operator-ui/css-stub-register.ts";
import { findChromium } from "./shoot.ts";

const [{ BoundedLoading, BoundedLoadingScript }, { LoadingRegion }, { OwnerAccountGate }] = await Promise.all([
  import("../../apps/console/src/app/(console)/components/bounded-loading.tsx"),
  import("../../apps/console/src/app/(console)/components/route-loading.tsx"),
  import("../../apps/console/src/app/(console)/components/shell-account.tsx"),
]);

const consoleRoot = new URL("../../apps/console/", import.meta.url);
const cssPath = new URL("src/app/globals.css", consoleRoot);
const routes = [
  {
    path: "/connect-an-app?client_id=example",
    render: () => createElement(OwnerAccountGate, { children: "Signed-in page", onRetry: () => undefined }),
    pending: "Checking your session…",
    reducedMotion: "reduce",
  },
  {
    path: "/apps/approvals/request",
    render: () => createElement(LoadingRegion, { label: "approval request", children: createElement("p", null, "Loading request…") }),
    pending: "Loading request…",
    reducedMotion: "no-preference",
  },
  {
    path: "/invite#token=example",
    render: () => createElement(BoundedLoading, { children: createElement("p", null, "Checking your invitation…") }),
    pending: "Checking your invitation…",
    reducedMotion: "no-preference",
  },
] as const;

test("a stalled console page replaces its pending line with Reload even when its script is blocked", { timeout: 30_000 }, async (t) => {
  const { css } = await postcss([tailwindPostcss({ base: fileURLToPath(consoleRoot) })]).process(
    await readFile(cssPath, "utf8"), { from: fileURLToPath(cssPath) },
  );
  const browser = await chromium.launch({ executablePath: findChromium() });
  t.after(() => browser.close());
  // This tooling suite runs outside the console's JSX transform.
  Object.assign(globalThis, { React });
  t.after(() => { Reflect.deleteProperty(globalThis, "React"); });

  const script = renderToStaticMarkup(createElement(BoundedLoadingScript));
  await Promise.all(routes.map(async ({ path, render, pending, reducedMotion }) => {
    const url = new URL(path, "http://console.test");
    const requestUrl = new URL(url);
    requestUrl.hash = "";
    const page = await browser.newPage({ reducedMotion });
    let blockedScripts = 0;
    await page.route("**/*", async (route) => {
      if (route.request().resourceType() === "script") {
        blockedScripts++;
        await route.abort();
      } else if (route.request().url() === requestUrl.href) {
        const markup = renderToStaticMarkup(render());
        await route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><style>${css}</style>${script}<script src="/page.js" defer></script><main>${markup}</main>`,
        });
      } else {
        await route.abort();
      }
    });

    await page.goto(url.href);
    assert.equal(blockedScripts, 1);
    const progress = page.getByText(pending, { exact: true });
    const reload = page.getByRole("link", { name: "Reload", exact: true });
    assert.ok(await progress.isVisible(), `initial progress for ${path}`);
    const region = progress.locator("xpath=ancestor::*[@data-loading-deadline][1]");
    const deadline = Number(await region.getAttribute("data-loading-deadline"));
    assert.equal(deadline, 15_000);
    assert.equal(await reload.count(), 0);
    await region.getByText("This page didn’t finish loading.", { exact: true }).waitFor({ timeout: deadline + 3_000 });
    assert.equal(await progress.isVisible(), false);
    assert.equal(await reload.count(), 1);

    const [request] = await Promise.all([
      page.waitForRequest((request) => request.isNavigationRequest() && request.url() === requestUrl.href),
      reload.click(),
    ]);
    assert.equal(request.method(), "GET");
    await progress.waitFor();
    assert.equal(page.url(), url.href);
  }));
});
