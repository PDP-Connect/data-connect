// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The one status of an address that stays on, as Home and Connect (StayOnNotice), the Settings
// card (StayOnNoticeView without its button) and the Settings row (remoteAccessWords) show it.
// Every case starts from the same /state answer.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { PersonDateProvider } from "../history/person-date-context.tsx";
import { remoteAccessRowNeedsAttention, remoteAccessWords } from "./remote-access-summary.ts";
import { StayOnNotice, StayOnNoticeView } from "./stay-on-notice.tsx";
import { type StayOnState, stayOnForDisplay, stayOnOf, stayOnWords } from "./stay-on-status.ts";

const NOON_UTC = Date.parse("2026-12-08T12:00:00.000Z");
const utc = { language: "en-US", zone: 0, now: NOON_UTC };

/** The /state answer the server gives, with nothing else on. */
const answer = (stayOn: StayOnState) => ({ route: null, stayOn });
const view = (stayOn: StayOnState, settings = { language: "en-US", zone: 0 }, showAction = true) =>
  renderToStaticMarkup(
    <PersonDateProvider settings={settings}>
      <StayOnNoticeView showAction={showAction} status={stayOnOf(answer(stayOn))} />
    </PersonDateProvider>
  );

test("a stopped address reads Off since <time> and the old address, with no Copy, on Home, Connect and Settings", () => {
  const status: StayOnState = {
    state: "off-since",
    since: new Date().toISOString(),
    cause: "address_stopped",
    oldAddress: "https://old-name.example",
    routeId: "r1",
  };
  const stopped =
    /Off since .+\. This temporary address stopped working\. Turn it on again to get a new address\. Apps you connected through the old address need the new one\./u;
  const words = stayOnWords(status, utc);
  assert.equal(words?.headline, "Off");
  assert.match(words?.sentence ?? "", new RegExp(`^${stopped.source}$`, "u"));
  assert.equal(words?.action, "Turn on again");
  assert.equal(words?.oldAddress, "https://old-name.example");
  // Home and Connect show StayOnNotice (this view with its button); the Settings card shows the same
  // view without it, next to its own Turn on.
  for (const [surface, html] of [
    ["Home and Connect", view(status)],
    ["the Settings card", view(status, undefined, false)],
  ] as const) {
    assert.match(html, stopped, surface);
    assert.match(html, /Old address, no longer works: <span[^>]*>https:\/\/old-name\.example<\/span>/u, surface);
    assert.doesNotMatch(html, /Copy|rr-g-copy|<code/u, `${surface}: no Copy control for the old address`);
  }
  assert.equal(view(status).match(/<a /gu)?.length, 1, "one button");
  assert.doesNotMatch(view(status, undefined, false), /<a /u, "the card’s own Turn on is its one button");
  // The Settings row: the same status, shortest form.
  assert.match(remoteAccessWords(answer(status), Date.now(), { language: "en-US", zone: 0 }), /^Off since [^.]+$/u);
  assert.equal(remoteAccessRowNeedsAttention({ ok: true, data: answer(status) }), true);
});

test("while what may be reachable is unknown, no surface says Off since", () => {
  const status: StayOnState = { state: "off-since", since: new Date().toISOString(), cause: "address_stopped", oldAddress: "https://old-name.example", routeId: null };
  const route = { status: "off", intent: "on", exposure: "unknown" };
  const unknown = { route, exposure: "unknown", stayOn: status };
  const shown = stayOnForDisplay(unknown);
  assert.equal(shown?.state, "cleanup-unconfirmed");
  const words = stayOnWords(shown, utc);
  assert.notEqual(words?.headline, "Off");
  assert.match(words?.sentence ?? "", /may still work/u);
  // Home and Connect (StayOnNotice) and the Settings card read the same display status.
  const html = renderToStaticMarkup(
    <PersonDateProvider settings={{ language: "en-US", zone: 0 }}>
      <StayOnNoticeView status={shown} />
    </PersonDateProvider>
  );
  assert.doesNotMatch(html, /Off since|Remote access is off/u);
  assert.match(html, /may still work/u);
  // The Settings row and its warning mark.
  const row = remoteAccessWords(unknown as never, Date.now(), { language: "en-US", zone: 0 });
  assert.doesNotMatch(row, /^Off/u);
  assert.equal(remoteAccessRowNeedsAttention({ ok: true, data: unknown }), true);
  // Once nothing may be reachable, Off since is said again.
  assert.equal(stayOnForDisplay({ ...unknown, exposure: "none" })?.state, "off-since");
});

test("Off since names the time in the person’s own zone and the day when it was not today", () => {
  const status: StayOnState = { state: "off-since", since: "2026-12-08T23:30:00.000Z", cause: "address_stopped", oldAddress: null, routeId: "r1" };
  // 23:30 UTC is already the 9th at 00:30 one hour east: the day is named.
  const east = stayOnWords(status, { language: "en-US", zone: 60, now: Date.parse("2026-12-09T08:00:00.000Z") });
  const west = stayOnWords(status, { language: "en-US", zone: -300, now: Date.parse("2026-12-08T23:45:00.000Z") });
  assert.match(east?.sentence ?? "", /^Off since 12:30\sAM\./u);
  assert.match(west?.sentence ?? "", /^Off since 6:30\sPM\./u);
  const yesterday = stayOnWords(status, { language: "en-US", zone: 0, now: Date.parse("2026-12-10T09:00:00.000Z") });
  assert.match(yesterday?.sentence ?? "", /^Off since Dec\s8, 11:30\sPM\./u);
});

test("an unknown cause reads the plain fallback, never a code", () => {
  const words = stayOnWords({ state: "off-since", since: "2026-12-08T11:00:00.000Z", cause: "some_new_code", oldAddress: null, routeId: null }, utc);
  assert.match(words?.sentence ?? "", /DataConnect could not turn it on again\.$/u);
  assert.doesNotMatch(words?.sentence ?? "", /some_new_code/u);
});

test("coming back reads Turning on again… on every surface, with no button", () => {
  const status: StayOnState = { state: "returning", since: null, routeId: null };
  const html = view(status);
  assert.match(html, /Turning on again…/u);
  assert.doesNotMatch(html, /<a /u);
  assert.equal(remoteAccessWords(answer(status)), "Turning on again…");
});

test("on at a new address gives the new address to copy; on at the same address says nothing more", () => {
  const moved: StayOnState = { state: "on", address: "https://new.example", changedFrom: "https://old.example", routeId: "r1" };
  const html = view(moved);
  assert.match(html, /Apps that use the old address can’t reach this server\. Give them the new one:/u);
  assert.match(html, /https:\/\/new\.example/u);
  assert.equal(view({ state: "on", address: "https://same.example", changedFrom: null, routeId: "r1" }), "");
});

test("a changed approval asks the owner to review it, with one button", () => {
  const html = view({ state: "needs-you", reason: "approval-changed", routeId: null });
  assert.match(html, /Needs you/u);
  assert.match(html, /changed what it tells you/u);
  assert.match(html, /Review and turn on/u);
  assert.equal(html.match(/<a /gu)?.length, 1);
});

test("an address closed outside DataConnect says so, and does not say that the way changed", () => {
  const html = view({ state: "needs-you", reason: "approval-ended", routeId: null });
  assert.match(html, /Needs you/u);
  assert.match(html, /closed outside DataConnect/u);
  assert.doesNotMatch(html, /changed/u);
  assert.match(html, /Review and turn on/u);
});

test("off with no cause shows nothing beyond the page’s own Off", () => {
  assert.equal(view({ state: "off", routeId: null }), "");
  assert.equal(remoteAccessWords(answer({ state: "off", routeId: null })), "Off");
});

test("a /state answer without stayOn (a host that keeps nothing on) shows nothing", () => {
  assert.equal(stayOnOf({ route: null }), null);
  assert.equal(stayOnOf(null), null);
});

test("the notice reads every answer to its end, refusals and errors too, so no read stays open", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const saved = { fetch: globalThis.fetch, window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  try {
    for (const [status, body] of [
      [409, { ok: false, error: { code: "host_runtime_unavailable" } }],
      [403, { ok: false, error: { code: "forbidden" } }],
      [200, { ok: true, data: answer({ state: "off", routeId: null }) }],
    ] as const) {
      const answered: Response[] = [];
      globalThis.fetch = async () => {
        const response = new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
        answered.push(response);
        return response;
      };
      const root = createRoot(dom.window.document.getElementById("root")!);
      await act(async () => {
        root.render(<PersonDateProvider settings={{ language: "en-US", zone: 0 }}><StayOnNotice /></PersonDateProvider>);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      act(() => root.unmount());
      assert.equal(answered.length, 1, `${status}: one read`);
      assert.equal(answered[0]!.bodyUsed, true, `${status}: the answer was read to its end`);
    }
  } finally {
    Object.assign(globalThis, saved);
  }
});
