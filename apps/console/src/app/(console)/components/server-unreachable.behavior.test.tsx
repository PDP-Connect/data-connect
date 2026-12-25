// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { CookieJar, JSDOM } from "jsdom";
import { test } from "node:test";

// The shared UI package is compiled outside this app's tsconfig, so its JSX reads a global React.
Object.assign(globalThis, { React });

const MARKER_KEY = "pdpp-server-unreachable-launch-v1";

test("audit failure shows the server address, not the trace endpoint, and gives the desktop app no address", () => {
  const page = readFileSync(new URL("../activity/[traceId]/page.tsx", import.meta.url), "utf8");
  assert.match(page, /<ServerUnreachableView[\s\S]*?desktop=\{desktop\}[\s\S]*?url=\{desktop \? "" : getAsInternalUrl\(\)\}/);
});

async function renderDetectedHost(desktop: boolean): Promise<string> {
  const env = {
    managed: process.env.PDPP_MANAGED_DESKTOP_HOST,
    launch: process.env.PDPP_DESKTOP_LAUNCH_ID,
    as: process.env.PDPP_AS_URL,
    rs: process.env.PDPP_RS_URL,
    restart: process.env.PDPP_DESKTOP_RESTART_VIA_NAVIGATION,
  };
  process.env.PDPP_MANAGED_DESKTOP_HOST = desktop ? "1" : "0";
  process.env.PDPP_DESKTOP_LAUNCH_ID = "launch-test";
  process.env.PDPP_DESKTOP_RESTART_VIA_NAVIGATION = "1";
  process.env.PDPP_AS_URL = "http://as.internal";
  process.env.PDPP_RS_URL = "http://rs.internal";
  try {
    const [{ isManagedDesktopHost }, { ServerUnreachableView }] = await Promise.all([
      import("../settings/settings-host.ts"),
      import("./server-unreachable-view.tsx"),
    ]);
    const html = renderToStaticMarkup(createElement(ServerUnreachableView, {
      desktop: isManagedDesktopHost(null),
      launchId: process.env.PDPP_DESKTOP_LAUNCH_ID ?? "",
      restartViaNavigation: process.env.PDPP_DESKTOP_RESTART_VIA_NAVIGATION === "1",
      url: process.env.PDPP_RS_URL ?? "",
      appVersion: "0.7.63-test",
    }));
    return new JSDOM(html).window.document.body.textContent ?? "";
  } finally {
    for (const [key, value] of Object.entries({
      PDPP_MANAGED_DESKTOP_HOST: env.managed,
      PDPP_DESKTOP_LAUNCH_ID: env.launch,
      PDPP_AS_URL: env.as,
      PDPP_RS_URL: env.rs,
      PDPP_DESKTOP_RESTART_VIA_NAVIGATION: env.restart,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function mount(options: {
  desktop: boolean;
  launchId: string;
  marker?: string | null;
  restartViaNavigation?: boolean;
  desktopWebview?: boolean;
  cookiesUnavailable?: boolean;
  onRestart?: () => void;
  onCopy?: (text: string) => void;
  clipboardError?: boolean;
  url?: string;
}) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  if (options.desktopWebview ?? options.restartViaNavigation) {
    Object.defineProperty(dom.window, "__PDPP_DESKTOP_WEBVIEW__", { value: true });
  }
  if (options.cookiesUnavailable) {
    Object.defineProperty(dom.window.document, "cookie", { get: () => { throw new Error("denied"); } });
  }
  if (options.onCopy || options.clipboardError) {
    Object.defineProperties(dom.window.navigator, {
      clipboard: { configurable: true, value: { writeText: async (text: string) => { if (options.clipboardError) throw new Error("denied"); options.onCopy?.(text); } } },
      platform: { configurable: true, value: "MacIntel" },
    });
  }
  for (const [key, value] of Object.entries({
    window: dom.window,
    self: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  if (options.marker !== undefined && options.marker !== null) dom.window.document.cookie = `${MARKER_KEY}=${options.marker}; Path=/; SameSite=Lax`;
  const { ServerUnreachableView } = await import("./server-unreachable-view.tsx");
  const root = createRoot(dom.window.document.getElementById("root")!);
  await act(async () => root.render(createElement(ServerUnreachableView, {
    desktop: options.desktop,
    launchId: options.launchId,
    restartViaNavigation: options.restartViaNavigation ?? false,
    onRestart: options.onRestart,
    url: options.url ?? "",
    appVersion: "0.7.63-test",
  })));
  return { dom, root, text: () => dom.window.document.body.textContent ?? "" };
}

test("desktop unreachable copy is plain and never shows deployment advice or a server URL", async () => {
  const { dom, root, text } = await mount({ desktop: true, launchId: "launch-a", url: "http://rs.internal" });
  assert.match(text(), /DataConnect needs to restart/);
  assert.match(text(), /Part of the app stopped running in the background\. Quit DataConnect and open it again\./);
  assert.doesNotMatch(text(), /http:\/\/rs\.internal|deployment|Docker|logs|Reference server/);
  assert.match(text(), /Copy report/);
  assert.equal(dom.window.document.cookie, `${MARKER_KEY}=launch-a`);
  await act(async () => root.unmount());
});

test("desktop restart button marks the launch and navigates through the host", async () => {
  const { DESKTOP_RESTART_PATH, restartDataConnect } = await import("../settings/failure-recovery.ts");
  const navigated: string[] = [];
  const { dom, root, text } = await mount({
    desktop: true,
    launchId: "launch-a",
    restartViaNavigation: true,
    onRestart: () => restartDataConnect("launch-a", (url) => navigated.push(url)),
  });
  const button = [...dom.window.document.querySelectorAll("button")].find((item) => item.textContent === "Restart DataConnect");
  assert.ok(button);
  assert.match(text(), /background\. Restart DataConnect\./);
  await act(async () => button.click());
  assert.equal(dom.window.document.cookie, `${MARKER_KEY}=launch-a`);
  assert.deepEqual(navigated, [`http://localhost${DESKTOP_RESTART_PATH}`]);
  assert.match(text(), /DataConnect needs to restart/);
  await act(async () => root.unmount());
  dom.window.close();
});

test("a regular browser on a managed console does not offer Restart", async () => {
  const { dom, root, text } = await mount({ desktop: true, launchId: "launch-a", restartViaNavigation: true, desktopWebview: false });
  assert.doesNotMatch(text(), /Restart DataConnect/);
  assert.match(text(), /Quit DataConnect and open it again/);
  await act(async () => root.unmount());
  dom.window.close();
});

test("double activation sends one restart, then timeout restores the action", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let restarts = 0;
  const { dom, root, text } = await mount({ desktop: true, launchId: "launch-a", restartViaNavigation: true, onRestart: () => { restarts += 1; } });
  const button = [...dom.window.document.querySelectorAll("button")].find((item) => item.textContent === "Restart DataConnect")!;
  await act(async () => { button.click(); button.click(); });
  assert.equal(restarts, 1);
  assert.equal(button.disabled, true);
  assert.match(text(), /Restarting/);
  assert.match(dom.window.document.querySelector('[role="status"]')?.textContent ?? "", /Restarting DataConnect/);
  await act(async () => t.mock.timers.tick(15_000));
  assert.equal(button.disabled, false);
  assert.match(text(), /Restart did not complete/);
  await act(async () => root.unmount());
  dom.window.close();
});

test("unmount clears the restart deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const clear = t.mock.method(globalThis, "clearTimeout");
  const { dom, root } = await mount({ desktop: true, launchId: "launch-a", restartViaNavigation: true, onRestart: () => {} });
  const button = [...dom.window.document.querySelectorAll("button")].find((item) => item.textContent === "Restart DataConnect")!;
  await act(async () => button.click());
  await act(async () => root.unmount());
  assert.equal(clear.mock.callCount(), 1);
  dom.window.close();
});

test("a synchronous restart failure restores the action immediately", async () => {
  const { dom, root, text } = await mount({ desktop: true, launchId: "launch-a", restartViaNavigation: true, onRestart: () => { throw new Error("failed"); } });
  const button = [...dom.window.document.querySelectorAll("button")].find((item) => item.textContent === "Restart DataConnect")!;
  await act(async () => button.click());
  assert.equal(button.disabled, false);
  assert.match(text(), /Restart did not complete/);
  await act(async () => root.unmount());
  dom.window.close();
});

test("the unreachable view follows the existing desktop host signal", async () => {
  const desktop = await renderDetectedHost(true);
  assert.match(desktop, /DataConnect needs to restart/);
  assert.doesNotMatch(desktop, /rs\.internal|deployment|Docker/);
  const selfHosted = await renderDetectedHost(false);
  assert.match(selfHosted, /DataConnect can’t reach its server/);
  assert.match(selfHosted, /http:\/\/rs\.internal/);
  assert.match(selfHosted, /Check that your server is running, then try again\./);
});

test("self-hosted unreachable copy keeps the URL behind Technical details and links to Troubleshooting", async () => {
  const { dom, root, text } = await mount({ desktop: false, launchId: "unused", url: "http://rs.internal" });
  assert.match(text(), /DataConnect can’t reach its server/);
  assert.match(text(), /http:\/\/rs\.internal/);
  assert.match(text(), /Check that your server is running, then try again\./);
  assert.match(text(), /Technical details/);
  assert.equal(dom.window.document.querySelector('a[href="/settings/troubleshooting"]')?.textContent, "Troubleshooting");
  await act(async () => root.unmount());
});

test("same-launch reload remains in the first desktop state", async () => {
  const { dom, root, text } = await mount({ desktop: true, launchId: "launch-a", marker: "launch-a" });
  assert.match(text(), /DataConnect needs to restart/);
  assert.doesNotMatch(text(), /DataConnect still can’t start/);
  await act(async () => root.unmount());
  dom.window.close();
});

test("a new launch that is still unreachable shows the report action", async () => {
  const copied: string[] = [];
  const { dom, root, text } = await mount({ desktop: true, launchId: "launch-b", marker: "launch-a", onCopy: (report) => copied.push(report) });
  assert.match(text(), /DataConnect still can’t start/);
  assert.match(text(), /Copy report/);
  assert.match(text(), /Part of DataConnect isn.t responding\./);
  assert.doesNotMatch(text(), /<details|Details/);
  await act(async () => dom.window.document.querySelector("button")?.click());
  assert.match(copied[0] ?? "", /What failed: Part of the app stopped responding\./);
  assert.match(text(), /Part of DataConnect isn.t responding\./);
  assert.match(copied[0] ?? "", /App version: 0\.7\.63-test/);
  assert.match(copied[0] ?? "", /OS: macOS/);
  assert.match(text(), /Copied/);
  await act(async () => root.unmount());
});

test("the second desktop state shows Restart and Copy report together", async () => {
  const { dom, root, text } = await mount({
    desktop: true,
    launchId: "launch-b",
    marker: "launch-a",
    restartViaNavigation: true,
    clipboardError: true,
  });
  assert.match(text(), /DataConnect still can’t start/);
  assert.match(text(), /Restart DataConnect/);
  assert.match(text(), /Copy report/);
  const restart = [...dom.window.document.querySelectorAll("button")].find((button) => button.textContent === "Restart DataConnect");
  const copy = [...dom.window.document.querySelectorAll("button")].find((button) => button.textContent === "Copy report");
  assert.ok(restart && copy);
  assert.equal(restart.parentElement?.parentElement, copy.parentElement?.parentElement);
  await act(async () => [...dom.window.document.querySelectorAll("button")].find((button) => button.textContent === "Copy report")?.click());
  assert.match(text(), /Couldn’t copy\. Select the report below and copy it\./);
  assert.match(text(), /Restart DataConnect/);
  await act(async () => root.unmount());
  dom.window.close();
});

test("recovery clears the stored desktop launch marker", async () => {
  const { dom, root, text } = await mount({ desktop: true, launchId: "launch-b", marker: "launch-a" });
  assert.match(text(), /DataConnect still can’t start/);
  const { clearUnreachableMarker } = await import("./server-unreachable-state.ts");
  await act(async () => clearUnreachableMarker());
  assert.equal(dom.window.document.cookie, "");
  assert.match(text(), /DataConnect needs to restart/);
  await act(async () => root.unmount());
  dom.window.close();
});

test("a launch marker survives a port change on the same loopback host", () => {
  const cookieJar = new CookieJar();
  const firstPort = new JSDOM("", { url: "http://127.0.0.1:4200", cookieJar });
  firstPort.window.document.cookie = `${MARKER_KEY}=launch-a; Path=/; SameSite=Lax`;
  const nextPort = new JSDOM("", { url: "http://127.0.0.1:5300", cookieJar });
  assert.equal(nextPort.window.document.cookie, `${MARKER_KEY}=launch-a`);
  firstPort.window.close();
  nextPort.window.close();
});

test("a fresh cookie jar still offers a report", async () => {
  const { dom, root, text } = await mount({ desktop: true, launchId: "launch-b" });
  assert.match(text(), /Copy report/);
  await act(async () => root.unmount());
  dom.window.close();
});

test("unreadable cookies still offer a report", async () => {
  const { dom, root, text } = await mount({ desktop: true, launchId: "launch-b", cookiesUnavailable: true });
  assert.match(text(), /Copy report/);
  await act(async () => root.unmount());
  dom.window.close();
});

test("the launch marker is persistent", async () => {
  const { dom, root } = await mount({ desktop: true, launchId: "launch-a" });
  const cookies = await dom.cookieJar.getCookies("http://localhost");
  assert.equal(cookies.find((cookie) => cookie.key === MARKER_KEY)?.maxAge, 86400);
  const serialized = dom.cookieJar.serializeSync();
  assert.ok(serialized);
  const freshJar = CookieJar.deserializeSync(serialized);
  const next = new JSDOM("", { url: "http://localhost", cookieJar: freshJar });
  assert.match(next.window.document.cookie, /launch-a/);
  next.window.close();
  await act(async () => root.unmount());
  dom.window.close();
});

test("copy failure shows a selectable report", async () => {
  const { dom, root, text } = await mount({ desktop: true, launchId: "launch-b", marker: "launch-a", clipboardError: true });
  assert.match(text(), /Copy report/);
  await act(async () => dom.window.document.querySelector("button")?.click());
  assert.match(text(), /Couldn’t copy\. Select the report below and copy it\./);
  assert.match(dom.window.document.querySelector("pre")?.textContent ?? "", /App version: 0\.7\.63-test/);
  assert.equal(dom.window.document.querySelector("pre")?.className.includes("select-text"), true);
  await act(async () => root.unmount());
});

test("the copied report includes what failed, the app version, and the operating system", async () => {
  const { unreachableReport } = await import("./server-unreachable-copy.ts");
  assert.equal(unreachableReport("0.7.63-test", "macOS"), "What failed: Part of the app stopped responding.\nApp version: 0.7.63-test\nOS: macOS");
});

test("the unreachable view is one shared notice whose Try again and Troubleshooting look pressable", async () => {
  const { buttonClass } = await import("./button.tsx");
  const { dom, root } = await mount({ desktop: false, launchId: "", url: "http://rs.internal" });
  const document = dom.window.document;
  const notice = document.querySelector(".border-destructive\\/30");
  assert.ok(notice, "drawn in the shared notice box, not its own bordered box");
  const retry = [...document.querySelectorAll("button")].find((item) => item.textContent === "Try again");
  assert.ok(retry, "a real Try again button");
  assert.doesNotMatch(retry.className, /rr-g-btn--quiet/, "not faint text");
  assert.ok(retry.className.includes(buttonClass({ tone: "outlined" })));
  const troubleshooting = document.querySelector('a[href="/settings/troubleshooting"]');
  assert.ok(troubleshooting?.className.includes(buttonClass({ tone: "outlined" })), "the link to Troubleshooting is drawn as a button");
  await act(async () => root.unmount());
  dom.window.close();
});
