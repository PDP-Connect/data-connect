// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock,test } from "node:test";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { clockLabel, personOffset } from "./day-cut.ts";
let refreshes = 0;
mock.module("next/navigation",{exports:{useRouter:()=>({refresh:()=>{refreshes+=1;}})}});
(globalThis as typeof globalThis & { React: typeof React; IS_REACT_ACT_ENVIRONMENT: boolean }).React = React;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const zone = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone);
for (const [cookies, expected] of [
  [[""], 1],
  [["dc-day-offset=120"], 1],
  [["dc-day-offset=120", `dc-time-zone=${zone}`], 0],
  [["dc-day-offset=bad"], 1],
] as const) test(`browser day cut handles ${cookies.filter(Boolean).join(", ") || "no cookie"}`,async()=>{
  const dom = new JSDOM('<div id="root"></div>',{url:"https://console.example"});
  const oldDocument = globalThis.document; const oldWindow = globalThis.window;
  const originalOffset = Date.prototype.getTimezoneOffset;
  Object.assign(globalThis,{document:dom.window.document,window:dom.window});
  Date.prototype.getTimezoneOffset=()=>-120;
  for (const cookie of cookies) if (cookie) document.cookie = cookie;
  refreshes=0;
  const root=createRoot(document.getElementById("root")!);
  try {
    const {DayCut}=await import("./day-cut-client.tsx");
    await act(async()=>{root.render(<DayCut />);});
    assert.equal(refreshes,expected); assert.match(document.cookie,/dc-day-offset=120/);
    assert.ok(document.cookie.split("; ").includes(`dc-time-zone=${zone}`));
    const offset = personOffset(document.cookie.split("; ").find(cookie => cookie.startsWith("dc-day-offset="))?.slice("dc-day-offset=".length), 0);
    assert.equal(clockLabel("2026-11-30T18:15:00.000Z", offset, "en-GB"), "20:15");
  } finally {
    await act(async()=>root.unmount()); Date.prototype.getTimezoneOffset=originalOffset;
    Object.assign(globalThis,{document:oldDocument,window:oldWindow});dom.window.close();
  }
});

test("a saved time zone is kept when the browser reports another; with none saved the browser's is used", async (t) => {
  const { resolvedOptions } = Intl.DateTimeFormat.prototype;
  t.mock.method(Intl.DateTimeFormat.prototype, "resolvedOptions", function (this: Intl.DateTimeFormat) {
    return { ...resolvedOptions.call(this), timeZone: "UTC" };
  });
  for (const [cookies, expectedRefreshes, expectedZone, expectedOffset] of [
    [["dc-day-offset=-360", "dc-time-zone=America%2FChicago"], 0, "America%2FChicago", "-360"],
    [[], 1, "UTC", "0"],
    [["dc-day-offset=-360", "dc-time-zone=not%20a%20zone"], 1, "UTC", "0"],
  ] as const) {
    const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example" });
    const oldDocument = globalThis.document; const oldWindow = globalThis.window;
    const originalOffset = Date.prototype.getTimezoneOffset;
    Object.assign(globalThis, { document: dom.window.document, window: dom.window });
    Date.prototype.getTimezoneOffset = () => 0;
    for (const cookie of cookies) document.cookie = cookie;
    refreshes = 0;
    const root = createRoot(document.getElementById("root")!);
    try {
      const { DayCut } = await import("./day-cut-client.tsx");
      await act(async () => { root.render(<DayCut />); });
      assert.equal(refreshes, expectedRefreshes, cookies.join(", ") || "no cookie");
      const jar = document.cookie.split("; ");
      assert.ok(jar.includes(`dc-time-zone=${expectedZone}`), document.cookie);
      assert.ok(jar.includes(`dc-day-offset=${expectedOffset}`), document.cookie);
    } finally {
      await act(async () => root.unmount()); Date.prototype.getTimezoneOffset = originalOffset;
      Object.assign(globalThis, { document: oldDocument, window: oldWindow }); dom.window.close();
    }
  }
});

test("a saved zone name this browser does not know is still kept", async (t) => {
  const { DateTimeFormat } = Intl;
  // A browser whose tables lack a newer name the server accepts: asking it about that name throws.
  t.mock.method(Intl, "DateTimeFormat", function (locale?: string | string[], options?: Intl.DateTimeFormatOptions) {
    if (options?.timeZone === "Pacific/Newer") throw new RangeError("Invalid time zone specified: Pacific/Newer");
    return new DateTimeFormat(locale, options);
  } as unknown as typeof Intl.DateTimeFormat);
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example" });
  const oldDocument = globalThis.document; const oldWindow = globalThis.window;
  Object.assign(globalThis, { document: dom.window.document, window: dom.window });
  document.cookie = "dc-day-offset=-360"; document.cookie = "dc-time-zone=Pacific%2FNewer";
  refreshes = 0;
  const root = createRoot(document.getElementById("root")!);
  try {
    const { DayCut } = await import("./day-cut-client.tsx");
    await act(async () => { root.render(<DayCut />); });
    assert.equal(refreshes, 0);
    assert.ok(document.cookie.split("; ").includes("dc-time-zone=Pacific%2FNewer"), document.cookie);
    assert.ok(document.cookie.split("; ").includes("dc-day-offset=-360"), document.cookie);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, { document: oldDocument, window: oldWindow }); dom.window.close();
  }
});
