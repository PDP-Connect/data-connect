// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// First-answer brief Part B replaces the single address page with a URL-selected assistant path.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectView } from "./connect-page.tsx";
import { assistants, assistantNeedsAddress } from "./assistants.ts";
import { buildAppPractice } from "../grants/app-practice.ts";
Object.assign(globalThis, { React });
const render = (props: Parameters<typeof ConnectView>[0]) =>
  renderToStaticMarkup(React.createElement(ConnectView, props));
test("chooser puts assistant selection in the URL and does not offer an address", () => {
  const html = render({ origin: "bad", apps: [] });
  for (const app of assistants) assert.ok(html.includes(`/connect?app=${app.id}`));
  assert.doesNotMatch(html, /Server address|Waiting for/);
  assert.doesNotMatch(render({ origin: "bad", apps: [], appId: "invalid" }), /Server address/);
});
test("each assistant renders appropriate steps for public, loopback, private and unusable addresses", () => {
  for (const app of assistants)
    for (const origin of ["https://data.example.com", "http://localhost:18700", "http://192.168.2.2:18700", "bad"]) {
      const html = render({
        origin,
        apps: [],
        appId: app.id,
        remoteAccess: React.createElement("p", null, "Existing turn-on component"),
      });
      assert.ok(html.includes(`Connect ${app.name}`));
      if (assistantNeedsAddress(app.id, origin)) {
        assert.match(html, /Existing turn-on component/);
        assert.doesNotMatch(html, /aria-label="Server address"|Waiting for/);
      } else {
        assert.match(html, /aria-label="Server address"/);
        assert.ok(html.includes(`Waiting for ${app.name} to ask`));
      }
    }
});
test("connected questions require held kinds and a matching app", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading")!;
  const app = { ...base, name: "ChatGPT" };
  assert.match(
    render({ origin: "https://data.example", apps: [app], appId: "chatgpt", heldKinds: ["orders"] }),
    /What did I order most recently/
  );
  assert.doesNotMatch(
    render({ origin: "https://data.example", apps: [app], appId: "chatgpt" }),
    /What did I order most recently|Ask it something only/
  );
  assert.doesNotMatch(render({ origin: "https://data.example", apps: [app], appId: "claude" }), /Claude is connected/);
});
test("pending requests link to approval; failed reads are distinct from waiting", () => {
  const base = buildAppPractice("several").apps[0]!;
  const app = { ...base, name: "ChatGPT", state: "waiting" as const, pendingId: "request-1" };
  assert.match(
    render({ origin: "https://data.example", apps: [app], appId: "chatgpt" }),
    /href="\/grants\/approvals\/request-1"/
  );
  assert.match(
    render({ origin: "https://data.example", apps: [], appId: "chatgpt", readFailed: true }),
    /Requests could not be checked/
  );
});

test("round-4: a pending request completes instructions and makes review current", () => {
  const app = {...buildAppPractice("several").apps[0]!, name: "ChatGPT", state: "waiting" as const, pendingId: "request-1"};
  const html = render({origin: "https://data.example", apps: [app], appId: "chatgpt"});
  assert.match(html, /data-state="done"/);
  assert.doesNotMatch(html, /Open “Plugins”|This page changes by itself/);
  assert.match(html, /class="[^"]*pdpp-btn--lg[^"]*" href="\/grants\/approvals\/request-1"/);
});

test("same-label pending clients each show their host and their own review link", () => {
  const base = buildAppPractice("several").apps[0]!;
  const apps = ["real.example", "other.example"].map((place, index) => ({
    ...base, name: "ChatGPT", state: "waiting" as const,
    pendingId: `request-${index}`, place, verified: false,
  }));
  const html = render({ origin: "https://data.example", apps, appId: "chatgpt" });
  assert.match(html, /Asked from real\.example · not verified/);
  assert.match(html, /Asked from other\.example · not verified/);
  for (let index = 0; index < 2; index++) assert.ok(html.includes(`/grants/approvals/request-${index}`));
});

test("same-label connected clients each show their host and access link", () => {
  const base = buildAppPractice("several").apps.find(app => app.state === "reading")!;
  const apps = ["real.example", "other.example"].map((place, index) => ({
    ...base, name: "ChatGPT", hrefId: `grant-${index}`, place, verified: false,
  }));
  const html = render({ origin: "https://data.example", apps, appId: "chatgpt" });
  for (const app of apps) {
    assert.ok(html.includes(app.place));
    assert.ok(html.includes(`/grants/${app.hrefId}`));
  }
});

test("remaining pending requests link to the Apps list", () => {
  const app = { ...buildAppPractice("several").apps[0]!, name: "ChatGPT", state: "waiting" as const, pendingId: "request-1" };
  const html = render({ origin: "https://data.example", apps: [app], appId: "chatgpt", moreApprovals: 3 });
  assert.match(html, /href="\/grants"/);
  assert.match(html, /3 more requests/);
});


test("a single connected app shows its origin and verification line", () => {
  const base = buildAppPractice("several").apps.find(app => app.state === "reading")!;
  const app = { ...base, name: "ChatGPT", place: "only.example", verified: false };
  const html = render({ origin: "https://data.example", apps: [app], appId: "chatgpt" });
  assert.match(html, /only\.example · not verified/);
});

test("same-name grants do not prove the selected assistant is connected", () => {
  const base = buildAppPractice("several").apps.find(app => app.state === "reading")!;
  const apps = ["first.example", "second.example"].map((place, index) => ({
    ...base, name: "ChatGPT", hrefId: `same-name-${index}`, place, verified: false,
    sources: [index === 0 ? "Mail" : "Calendar"],
  }));
  const html = render({ origin: "https://data.example", apps, appId: "chatgpt" });
  assert.doesNotMatch(html, /ChatGPT is connected|It can read Mail/);
  assert.match(html, /App grants named ChatGPT/);
  for (const app of apps) {
    assert.ok(html.includes(`/grants/${app.hrefId}`));
    assert.ok(html.includes(app.place));
  }
});

test("an unrelated unverified same-name grant leaves the assistant setup entry point visible", () => {
  const base = buildAppPractice("several").apps.find(app => app.state === "reading")!;
  const app = { ...base, name: "ChatGPT", hrefId: "unrelated-grant", place: "unrelated.example", verified: false };
  const html = render({ origin: "https://data.example", apps: [app], appId: "chatgpt", heldKinds: ["orders"] });
  assert.match(html, /Add DataConnect in ChatGPT/);
  assert.match(html, /aria-label="Server address"/);
  assert.doesNotMatch(html, /Ask it something only your data can answer/);
  assert.match(html, /href="\/grants\/unrelated-grant"/);
});
