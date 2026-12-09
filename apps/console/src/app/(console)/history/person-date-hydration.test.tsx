// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { personDate, personDateSettings, personDateTime, personDayHeading } from "./day-cut.ts";
import { PersonDateProvider, usePersonDate } from "./person-date-context.tsx";

(globalThis as typeof globalThis & { React: typeof React; IS_REACT_ACT_ENVIRONMENT: boolean }).React = React;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const INSTANT = Date.UTC(2026, 11, 7, 3, 30);
const NOW = Date.UTC(2026, 11, 7, 12);
const AFTERNOON = Date.UTC(2026, 11, 7, 13, 30);

/** A client component that writes dates the way every client component does: from the layout's language and zone. */
function Dates({ at = INSTANT }: { at?: number }) {
  const { language, zone } = usePersonDate();
  return (
    <p>
      {personDate(at, zone, language, NOW)} | {personDateTime(at, zone, language, NOW)} | {personDayHeading("2026-12-06", language, "2026")}
    </p>
  );
}

// The request: a German browser in New York. The server reads both from the request alone (Accept-Language and the
// zone cookie); the client is given the same pair by the layout and never reads the browser's own.
const REQUEST = { acceptLanguage: "de-DE,de;q=0.9,en;q=0.8", offsetCookie: "-300", zoneCookie: "America/New_York" };

test("the server and the client write the same text for the same language and zone, and hydration does not mismatch", async () => {
  const settings = personDateSettings(REQUEST.acceptLanguage, REQUEST.offsetCookie, REQUEST.zoneCookie);
  const html = renderToString(<PersonDateProvider settings={settings}><Dates /></PersonDateProvider>);
  assert.equal(html.replace(/<!-- -->/g, ""), "<p>6.\u00a0Dez. | 6.\u00a0Dez., 22:30 | Sonntag, 6.\u00a0Dezember</p>", "the server text, in the request's language and zone");

  // The browser's own language is English (jsdom says en-US) and its zone is not New York's: neither is read.
  const dom = new JSDOM(`<div id="root">${html}</div>`, { url: "https://console.example/" });
  const previous = { document: globalThis.document, window: globalThis.window };
  assert.equal(dom.window.navigator.language, "en-US");
  Object.assign(globalThis, { document: dom.window.document, window: dom.window });
  const problems: unknown[] = [];
  let root: ReturnType<typeof hydrateRoot> | undefined;
  try {
    await act(async () => {
      root = hydrateRoot(document.getElementById("root") as HTMLElement, <PersonDateProvider settings={settings}><Dates /></PersonDateProvider>, { onRecoverableError: (error) => problems.push(error) });
    });
    assert.deepEqual(problems, [], "hydration reports no mismatch");
    assert.equal(document.querySelector("p")?.textContent, "6.\u00a0Dez. | 6.\u00a0Dez., 22:30 | Sonntag, 6.\u00a0Dezember");
  } finally {
    await act(async () => root?.unmount());
    Object.assign(globalThis, previous);
    dom.window.close();
  }
});

test("the same instant is written in each reader's own language, with no country hardcoded", () => {
  const written = (acceptLanguage: string) => {
    const settings = personDateSettings(acceptLanguage, "0", "UTC");
    return renderToString(<PersonDateProvider settings={settings}><Dates at={AFTERNOON} /></PersonDateProvider>).replace(/<!-- -->/g, "").replace(/<\/?p>/g, "");
  };
  assert.equal(written("en-US"), "Dec\u00a07 | Dec\u00a07, 1:30\u00a0PM | Sunday, December\u00a06");
  assert.equal(written("en-GB"), "7\u00a0Dec | 7\u00a0Dec, 13:30 | Sunday 6\u00a0December");
  assert.equal(written("de-DE"), "7.\u00a0Dez. | 7.\u00a0Dez., 13:30 | Sonntag, 6.\u00a0Dezember");
});
