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
test("connected questions need held kinds and an approval from this page's wait", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading")!;
  const app = { ...base, name: "ChatGPT", clientIds: ["client-1"] };
  assert.match(
    render({ origin: "https://data.example", apps: [app], appId: "chatgpt", heldKinds: ["orders"], waited: ["client-1"] }),
    /What did I order most recently/
  );
  assert.doesNotMatch(
    render({ origin: "https://data.example", apps: [app], appId: "chatgpt", waited: ["client-1"] }),
    /What did I order most recently|Ask it something only/
  );
  assert.doesNotMatch(
    render({ origin: "https://data.example", apps: [app], appId: "chatgpt", heldKinds: ["orders"] }),
    /What did I order most recently|You allowed an app/
  );
});
test("pending requests link to approval; failed reads are distinct from waiting", () => {
  const base = buildAppPractice("several").apps[0]!;
  const app = { ...base, name: "ChatGPT", state: "waiting" as const, pendingId: "request-1" };
  assert.match(
    render({ origin: "https://data.example", apps: [app], appId: "chatgpt" }),
    /href="\/grants\/approvals\/request-1"/
  );
  const failure = render({ origin: "https://data.example", apps: [], appId: "chatgpt", readFailed: true });
  assert.ok(failure.includes('Couldn’t load app requests'));
  assert.ok(failure.includes('<form action="/connect" method="get">'));
  assert.ok(failure.includes('name="app" value="chatgpt"'));
  assert.ok(failure.includes('>Reload</button>'));
  assert.ok(!failure.includes("This page updates when"));
  const waitingPage = render({ origin: "https://data.example", apps: [], appId: "chatgpt" });
  assert.ok(waitingPage.includes("This page updates when ChatGPT asks."));
});

const waiting = (over: Record<string, unknown>) => ({
  ...buildAppPractice("several").apps[0]!, name: "ChatGPT", state: "waiting" as const, pendingId: "request-1",
  clientIds: ["client-1"], place: "", verified: false, ...over,
});

test("an unverified same-name pending request keeps the instructions and says it is not verified", () => {
  const html = render({ origin: "https://data.example", apps: [waiting({})], appId: "chatgpt" });
  assert.match(html, /says it is ChatGPT · not verified/);
  assert.match(html, /aria-label="Server address"/);
  assert.match(html, /Add DataConnect in ChatGPT/);
  assert.doesNotMatch(html, /data-state="done"|You allowed an app/);
  assert.match(html, /class="[^"]*pdpp-btn--lg[^"]*" href="\/grants\/approvals\/request-1"/);
});

test("a verified pending request shows the address it was verified at and still keeps the instructions", () => {
  const html = render({ origin: "https://data.example", apps: [waiting({ place: "chatgpt.com", verified: true })], appId: "chatgpt" });
  assert.match(html, /ChatGPT · verified at chatgpt\.com/);
  assert.doesNotMatch(html, /says it is/);
  assert.match(html, /aria-label="Server address"/);
  assert.doesNotMatch(html, /data-state="done"/);
});

test("a request is shown as it describes itself, not matched to the chosen assistant", () => {
  const html = render({ origin: "https://data.example", apps: [waiting({ name: "Claude" })], appId: "chatgpt" });
  assert.match(html, /says it is Claude · not verified/);
  assert.match(html, /href="\/grants\/approvals\/request-1"/);
});

test("a request approved from this page's wait finishes the setup", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading")!;
  const granted = { ...base, name: "ChatGPT", clientIds: ["client-1"], verified: false };
  const html = render({ origin: "https://data.example", apps: [granted], appId: "chatgpt", waited: ["client-1"] });
  assert.match(html, /You allowed an app/);
  assert.doesNotMatch(html, /Add DataConnect in ChatGPT|aria-label="Server address"/);
});

test("a verified grant of another app with the same name does not finish the setup", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading")!;
  const other = { ...base, name: "ChatGPT", clientIds: ["someone-else"], verified: true };
  const html = render({ origin: "https://data.example", apps: [other], appId: "chatgpt", waited: ["client-1"] });
  assert.match(html, /Add DataConnect in ChatGPT/);
  assert.doesNotMatch(html, /You allowed an app/);
});

test("same-label pending clients each show their verified address and their own review link", () => {
  const apps = ["real.example", "other.example"].map((place, index) =>
    waiting({ pendingId: `request-${index}`, clientIds: [`client-${index}`], place, verified: true }));
  const html = render({ origin: "https://data.example", apps, appId: "chatgpt" });
  assert.match(html, /ChatGPT · verified at real\.example/);
  assert.match(html, /ChatGPT · verified at other\.example/);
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
  assert.ok(html.includes("only.example · Identity not verified"));
});

test("same-name grants do not prove the selected assistant is connected", () => {
  const base = buildAppPractice("several").apps.find(app => app.state === "reading")!;
  const apps = ["first.example", "second.example"].map((place, index) => ({
    ...base, name: "ChatGPT", hrefId: `same-name-${index}`, place, verified: false,
    sources: [index === 0 ? "Mail" : "Calendar"],
  }));
  const html = render({ origin: "https://data.example", apps, appId: "chatgpt" });
  assert.doesNotMatch(html, /ChatGPT is connected|It can read Mail/);
  assert.match(html, /Apps listed as ChatGPT/);
  assert.doesNotMatch(html, />ChatGPT can already read</);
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

test("an app verified at the assistant's address names the assistant and the types of data it can read", () => {
  const assistant = assistants.find((entry) => entry.id === "claude");
  const readingApp = buildAppPractice("several").apps.find((candidate) => candidate.state === "reading");
  assert.ok(assistant?.url && readingApp);
  const [access] = readingApp.sourceAccess;
  assert.ok(access);
  const app = {
    ...readingApp,
    name: assistant.name,
    place: new URL(assistant.url).hostname,
    clientIds: [`${assistant.url}/client-metadata`],
    verified: true,
    sourceAccess: [{ ...access, in_force: true, name: "Steam", kindNames: ["Owned games"] }],
  };
  const html = render({ origin: "https://data.example", apps: [app], appId: assistant.id });
  assert.ok(html.includes(`>${assistant.name} can already read<`));
  assert.ok(html.includes("Steam: Owned games"));
  assert.ok(!html.includes("Identity not verified"));
});

test("a local return address is omitted from the access row while its identity warning links to the app", () => {
  const readingApp = buildAppPractice("several").apps.find((candidate) => candidate.state === "reading");
  assert.ok(readingApp);
  const app = { ...readingApp, name: "ChatGPT", place: "this computer", verified: false };
  const html = render({ origin: "https://data.example", apps: [app], appId: "chatgpt" });
  const row = html.match(new RegExp(`<a[^>]+href="/grants/${app.hrefId}"[^>]*>[\\s\\S]*?</a>`))?.[0];
  assert.ok(row);
  assert.ok(row.includes("Identity not verified"));
  assert.ok(!row.includes("this computer"));
});

test("an assistant with a relative or schemeless address still renders", () => {
  const assistant = assistants.find((entry) => entry.id === "claude");
  assert.ok(assistant);
  const originalUrl = assistant.url;
  try {
    for (const url of ["/apps/claude", "claude.ai"]) {
      assistant.url = url;
      const html = render({ origin: "https://data.example", apps: [], appId: assistant.id });
      assert.match(html, /Connect Claude/);
      assert.ok(html.includes(`href="${url}"`));
      assert.doesNotMatch(html, /verified at/);
    }
  } finally {
    assistant.url = originalUrl;
  }
});
