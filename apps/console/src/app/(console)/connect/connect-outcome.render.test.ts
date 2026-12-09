// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectView } from "./connect-page.tsx";
import { buildAppPractice } from "../apps/app-practice.ts";
import { outcomeHeldKinds } from "./refresh-connect.tsx";
import { PersonDateProvider } from "../history/person-date-context.tsx";
Object.assign(globalThis, { React });

for (const [state, words] of [["approved", "Example can read your data now"], ["refused", "You did not allow Example."], ["expired", "The request from Example ran out."]] as const) {
  test(`returning with a ${state} request shows its outcome`, () => {
    const html = renderToStaticMarkup(React.createElement(ConnectView, { serverAddress: { kind: "this-computer", address: "http://localhost", mcpUrl: "http://localhost/mcp" }, apps: [], appId: "claude-code", outcome: { state, name: "Example", address: null } }));
    assert.ok(html.includes(words), html);
    if (state === "refused") {
      assert.match(html, /Start again/);
      assert.match(html, /href="\/connect-an-app\?app=claude-code"/);
    }
  });
}
test("a refused request says the app cannot read and that nothing was shared", () => {
  const html = renderToStaticMarkup(React.createElement(ConnectView, { serverAddress: { kind: "this-computer", address: "http://localhost", mcpUrl: "http://localhost/mcp" }, apps: [], appId: "claude-code", outcome: { state: "refused", name: "Example", address: null } }));
  assert.ok(html.includes("Example can’t read your data. Nothing was shared."), html);
});
test("an expired request names the app, says nothing was shared, and sends the person back to it or Home", () => {
  const html = renderToStaticMarkup(React.createElement(ConnectView, { serverAddress: { kind: "this-computer", address: "http://localhost", mcpUrl: "http://localhost/mcp" }, apps: [], appId: "claude-code", outcome: { state: "expired", name: "Example", address: null } }));
  assert.ok(html.includes("Nothing was shared. Go back to Example and ask again."), html);
  // Only the app can ask again: no "Start again" that leads back to this same page.
  assert.doesNotMatch(html, /Start again/);
  assert.match(html, /<a [^>]*href="\/"[^>]*>Go to Home<\/a>/);
  // An app that gave no name is still a sentence.
  const unnamed = renderToStaticMarkup(React.createElement(ConnectView, { serverAddress: { kind: "this-computer", address: "http://localhost", mcpUrl: "http://localhost/mcp" }, apps: [], appId: "claude-code", outcome: { state: "expired", name: null, address: null } }));
  assert.ok(unnamed.includes("The request from this app ran out."), unnamed);
  assert.ok(unnamed.includes("Go back to the app and ask again."), unnamed);
});
test("an approved outcome after a fresh load shows its questions and access row", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading");
  assert.ok(base);
  const app = { ...base, name: "Example", clientIds: ["client-example"], hrefId: "grant-example" };
  const html = renderToStaticMarkup(React.createElement(ConnectView, {
    serverAddress: { kind: "this-computer", address: "http://localhost", mcpUrl: "http://localhost/mcp" },
    apps: [app],
    appId: "claude-code",
    heldKinds: ["owned_games"],
    outcome: { state: "approved", name: "Example", address: null, clientId: "client-example" },
  }));
  assert.ok(html.includes("Example can read your data now"), html);
  assert.ok(html.includes("Ask it one of these. This page will show what it reads."), html);
  assert.ok(html.includes("Which of my games have I never played?"), html);
  assert.ok(html.includes(">Copy<"), html);
  assert.ok(html.includes('href="/apps/grant-example"'), html);
  // One name for the app that answered: the steps name it as the headline does, not the assistant chosen for the instructions.
  assert.ok(html.includes("Add DataConnect in Example"), html);
  assert.ok(html.includes("Choose what Example may read"), html);
  assert.ok(html.includes("Example can read"), html);
  assert.doesNotMatch(html, /(?:Add DataConnect in|Choose what) Claude Code/);
});
test("a waiting request keeps the existing setup page", () => {
  const props = { serverAddress: { kind: "this-computer", address: "http://localhost", mcpUrl: "http://localhost/mcp" } as const, apps: [], appId: "claude-code" };
  assert.equal(renderToStaticMarkup(React.createElement(ConnectView, { ...props, outcome: { state: "waiting", name: "Example", address: null } })), renderToStaticMarkup(React.createElement(ConnectView, props)));
});

test("Connect writes its first read's count and source list in the person's language", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading");
  assert.ok(base);
  const app = { ...base, clientIds: ["client-example"] };
  const view = React.createElement(ConnectView, {
    serverAddress: { kind: "this-computer", address: "http://localhost", mcpUrl: "http://localhost/mcp" },
    apps: [app],
    appId: "claude-code",
    latestRead: { count: 1234, sourceNames: ["Notes", "Photos"], records: [], recordsFailed: false, now: Date.now() },
    outcome: { state: "approved", name: "Example", address: null, clientId: "client-example" },
  });
  const html = renderToStaticMarkup(React.createElement(
    PersonDateProvider, { settings: { language: "de-DE", zone: "UTC" }, children: view }
  ));
  assert.match(html, /It read 1\.234 records from Notes und Photos\./);
});
test("an approved outcome with no matching reading app borrows no other app's questions", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading");
  assert.ok(base);
  const other = { ...base, clientIds: ["client-other"] };
  const model = { apps: [other], heldKinds: ["owned_games"], heldSources: [] };
  assert.deepEqual(outcomeHeldKinds(model, { state: "approved", clientId: "client-gone" }), []);
  assert.deepEqual(outcomeHeldKinds(model, { state: "approved", clientId: null }), []);
  assert.deepEqual(outcomeHeldKinds(model, null), ["owned_games"]);
  const html = renderToStaticMarkup(React.createElement(ConnectView, {
    serverAddress: { kind: "this-computer", address: "http://localhost", mcpUrl: "http://localhost/mcp" },
    apps: [other],
    appId: "claude-code",
    heldKinds: outcomeHeldKinds(model, { state: "approved", clientId: "client-gone" }),
    outcome: { state: "approved", name: "Example", address: null, clientId: "client-gone" },
  }));
  assert.ok(html.includes("Example can read your data now"), html);
  assert.ok(!html.includes("Ask it one of these."), html);
  assert.ok(!html.includes("This page will show what it reads."), html);
  assert.ok(!html.includes("What it can read"), html);
});
test("an approved outcome names its own app and asks its questions even when another app was approved earlier", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading");
  assert.ok(base);
  const earlier = { ...base, name: "Earlier", clientIds: ["client-earlier"], hrefId: "grant-earlier" };
  const requested = { ...base, name: "Requested", clientIds: ["client-requested"], hrefId: "grant-requested" };
  const model = { apps: [earlier, requested], heldKinds: [], heldSources: [] };
  const outcome = { state: "approved" as const, name: "Requested", address: null, clientId: "client-requested" };
  const now = Date.now();
  for (const latestRead of [undefined, { count: 2, sourceNames: ["Steam"], records: [], recordsFailed: false, now }]) {
    const html = renderToStaticMarkup(React.createElement(ConnectView, {
      serverAddress: { kind: "this-computer", address: "http://localhost", mcpUrl: "http://localhost/mcp" },
      apps: [earlier, requested],
      waited: ["client-earlier"],
      appId: "claude-code",
      heldKinds: outcomeHeldKinds(model, outcome),
      latestRead,
      outcome,
    }));
    assert.ok(html.includes("Requested"), html);
    assert.ok(!html.includes("Earlier just read your data") && !html.includes("Earlier can read your data now"), html);
  }
});

test("an approved outcome that cannot name its app lists no other app's access", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading");
  assert.ok(base);
  const earlier = { ...base, name: "Earlier", clientIds: ["client-earlier"], hrefId: "grant-earlier" };
  const outcome = { state: "approved" as const, name: "Requested", address: null, clientId: null };
  const html = renderToStaticMarkup(React.createElement(ConnectView, {
    serverAddress: { kind: "this-computer", address: "http://localhost", mcpUrl: "http://localhost/mcp" },
    apps: [earlier],
    waited: ["client-earlier"],
    appId: "claude-code",
    heldKinds: [],
    outcome,
  }));
  assert.ok(html.includes("Requested can read your data now"), html);
  assert.ok(!html.includes("grant-earlier"), html);
  assert.ok(!html.includes("This page will show what it reads"), html);
});
