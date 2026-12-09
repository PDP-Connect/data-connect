// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The one status of an address that stays on, as Home and Connect (StayOnNotice), the Settings
// card (StayOnNoticeView without its button) and the Settings row (remoteAccessWords) show it.
// Every case starts from the same /state answer.
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PersonDateProvider } from "../history/person-date-context.tsx";
import { remoteAccessRowNeedsAttention, remoteAccessWords } from "./remote-access-summary.ts";
import { StayOnNoticeView } from "./stay-on-notice.tsx";
import { type StayOnState, stayOnOf, stayOnWords } from "./stay-on-status.ts";

const NOON_UTC = Date.parse("2026-12-08T12:00:00.000Z");
const utc = { language: "en-US", zone: 0, now: NOON_UTC };

/** The /state answer the server gives, with nothing else on. */
const answer = (stayOn: StayOnState) => ({ routes: [], reasons: {}, stayOn });
const view = (stayOn: StayOnState, settings = { language: "en-US", zone: 0 }) =>
  renderToStaticMarkup(
    <PersonDateProvider settings={settings}>
      <StayOnNoticeView status={stayOnOf(answer(stayOn))} />
    </PersonDateProvider>
  );

test("a failed check reads Off since <time>, with one button, on every surface", () => {
  const status: StayOnState = { state: "off-since", since: new Date().toISOString(), cause: "address_stopped", routeId: "r1" };
  const words = stayOnWords(status, utc);
  assert.equal(words?.headline, "Off");
  assert.match(words?.sentence ?? "", /^Off since .+\. The temporary address stopped\.$/u);
  assert.equal(words?.action, "Turn on again");
  const html = view(status);
  assert.match(html, /Remote access is off/u);
  assert.match(html, /Off since .+\. The temporary address stopped\./u);
  assert.equal(html.match(/<a /gu)?.length, 1, "one button");
  assert.match(remoteAccessWords(answer(status), Date.now(), { language: "en-US", zone: 0 }), /^Off since /u);
  assert.equal(remoteAccessRowNeedsAttention({ ok: true, data: answer(status) }), true);
});

test("Off since names the time in the person's own zone and the day when it was not today", () => {
  const status: StayOnState = { state: "off-since", since: "2026-12-08T23:30:00.000Z", cause: "address_stopped", routeId: "r1" };
  // 23:30 UTC is already the 9th at 00:30 one hour east: the day is named.
  const east = stayOnWords(status, { language: "en-US", zone: 60, now: Date.parse("2026-12-09T08:00:00.000Z") });
  const west = stayOnWords(status, { language: "en-US", zone: -300, now: Date.parse("2026-12-08T23:45:00.000Z") });
  assert.match(east?.sentence ?? "", /^Off since 12:30\sAM\./u);
  assert.match(west?.sentence ?? "", /^Off since 6:30\sPM\./u);
  const yesterday = stayOnWords(status, { language: "en-US", zone: 0, now: Date.parse("2026-12-10T09:00:00.000Z") });
  assert.match(yesterday?.sentence ?? "", /^Off since Dec 8, 11:30\sPM\./u);
});

test("an unknown cause reads the plain fallback, never a code", () => {
  const words = stayOnWords({ state: "off-since", since: "2026-12-08T11:00:00.000Z", cause: "some_new_code", routeId: null }, utc);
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
  assert.match(html, /Apps that use the old address can&#x27;t reach this server\. Give them the new one:/u);
  assert.match(html, /https:\/\/new\.example/u);
  assert.equal(view({ state: "on", address: "https://same.example", changedFrom: null, routeId: "r1" }), "");
});

test("a changed approval asks the owner to review it, with one button", () => {
  const html = view({ state: "needs-you", reason: "approval-changed", routeId: null });
  assert.match(html, /Needs your action/u);
  assert.match(html, /changed what it tells you/u);
  assert.match(html, /Review and turn on/u);
  assert.equal(html.match(/<a /gu)?.length, 1);
});

test("off with no cause shows nothing beyond the page's own Off", () => {
  assert.equal(view({ state: "off", routeId: null }), "");
  assert.equal(remoteAccessWords(answer({ state: "off", routeId: null })), "Off");
});

test("a /state answer without stayOn (a host that keeps nothing on) shows nothing", () => {
  assert.equal(stayOnOf({ routes: [] }), null);
  assert.equal(stayOnOf(null), null);
});
