// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ConsentFinished,
  ConsentScreen,
  ConsentUnavailable,
} from "../../../components/consent-screen/consent-screen-client.tsx";
import { buildConsentDemoModel } from "../../../components/consent-screen/consent-screen-demo.ts";
import { ConnectView } from "../connect/connect-page.tsx";
import { AppAccessList } from "./app-access-list.tsx";
import { APP_PRACTICE_STATES, buildAppPractice } from "./app-practice.ts";
import { guardTechnicalDetails } from "../history/technical-details-guard.ts";

mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { useRouter: () => ({ refresh() {} }) } });
mock.module("./remove-app-action.ts", { namedExports: { removeAppAction: async () => ({ ok: true, message: null }) } });
mock.module("../lib/ref-client.ts", { namedExports: { listAppAccess: async () => ({ data: [] }) } });
const { SourceAppsList } = await import("../sources/[connector]/source-apps.tsx");
const { AppPage } = await import("./[grantId]/app-page.tsx");
Object.assign(globalThis, { React });
const action = async () => ({ ok: true as const, redirectUrl: "" });
function plain(element: React.ReactElement) {
  const dom = new JSDOM(renderToStaticMarkup(element));
  // Check "Technical details" on the intact page first, so nothing removed below can hide a bad use.
  guardTechnicalDetails(dom.window.document);
  for (const node of dom.window.document.querySelectorAll("details")) {
    if (node.querySelector("summary")?.textContent === "Technical details") {
      node.remove();
    }
  }
  for (const command of dom.window.document.querySelectorAll("code")) {
    command.remove();
  }
  const kept = guardTechnicalDetails(dom.window.document);
  const text = kept
    .replaceAll("Add custom MCP server", "")
    .replaceAll("Add custom connector", "")
    .replaceAll("“/mcp”", "")
    // A calendar's kind of record is named "Your events"; a row's lines are now joined by " · ", so
    // the word stands alone where it used to run into the next line's text.
    .replaceAll("Your events", "");
  dom.window.close();
  assert.doesNotMatch(
    text || "",
    /\b(?:grant|client|scope|OAuth|bearer|token|registration|package|trace|challenge|digest|consent|revoke|revoked|issued|active|events|state|peek|manifest|connector|operator|instance|dashboard|credential|seal|browser-backed|MCP)\b/i
  );
  assert.doesNotMatch(text || "", /Status not available|Not shown|An app(?! that gave no name| wants to read)/);
  return text || "";
}
for (const state of APP_PRACTICE_STATES) {
  test(`plain, consistent app practice: ${state}`, () => {
    const { apps } = buildAppPractice(state);
    plain(React.createElement(AppAccessList, { now: Date.now(), apps: apps.filter(row => row.state === "reading") }));
    const app = state === "app-waiting" ? apps.find((row) => row.state === "waiting") : apps[0];
    if (app) {
      plain(React.createElement(AppPage, { app, demo: state }));
    }
    if (state === "thirty") {
      assert.equal(apps.length, 1);
      assert.equal(apps[0]?.clientIds.length, 30);
      assert.equal(apps[0]?.grantIds.length, 60);
    }
    if (state === "forty") {
      assert.equal(apps.length, 40);
    }
    if (state === "five") {
      assert.equal(apps.length, 5);
    }
    if (state === "expired") {
      assert.equal(app?.state, "stopped");
    }
    if (state === "app-twelve") {
      assert.equal(app?.sourceAccess.length, 12);
    }
  });
}
for (const state of ["normal", "many", "one", "some", "verified", "not-verified", "empty", "kinds-open"] as const) {
  test(`plain approval practice: ${state}`, () => {
    const model = buildConsentDemoModel(state);
    plain(
      React.createElement(ConsentScreen, {
        model,
        acceptAction: action,
        rejectAction: action,
        demoOnly: true,
        openKinds: state === "kinds-open",
      })
    );
    if (state === "empty") {
      assert.equal(model.sources.length, 0);
    }
  });
}
for (const kind of ["expired", "error", "answered"] as const) {
  test(`plain unavailable practice: ${kind}`, () => {
    plain(React.createElement(ConsentUnavailable, { kind }));
  });
}
for (const allowed of [true, false]) {
  test(`plain answered practice: ${allowed}`, () => {
    plain(React.createElement(ConsentFinished, { appName: "ChatGPT", allowed }));
  });
}
for (const state of ["empty", "local", "one", "several"]) {
  test(`plain Connect practice: ${state}`, () => {
    plain(
      React.createElement(ConnectView, {
        serverAddress: state === "local" ? { kind: "unknown" } : { kind: "public", address: "https://data.northwind.example", mcpUrl: "https://data.northwind.example/mcp" },
        apps: buildAppPractice(state === "local" ? "empty" : state).apps,
      })
    );
  });
}

for (const allowed of [true, false]) {
  test(`source app section matches the exact connection: ${allowed}`, () => {
    const apps = buildAppPractice("one").apps;
    const text = plain(
      React.createElement(SourceAppsList, { apps, connectionId: allowed ? "practice-gmail" : "other-account" })
    );
    if (allowed) {
      assert.match(text, /ChatGPT/);
      assert.match(text, /since/);
    } else {
      assert.match(text, /No app can read your data yet/);
    }
  });
}

test("the real-shaped practice has 56 permissions and exactly 45 source rows everywhere", () => {
  const { apps } = buildAppPractice("app-fifty-six");
  const app = apps[0]!;
  assert.equal(app.grantIds.length, 56);
  assert.equal(app.sources.length, 45);
  assert.equal(app.sourceAccess.length, 45);
  const html = renderToStaticMarkup(React.createElement(AppPage, { app, demo: "app-fifty-six" }));
  assert.equal((html.match(/data-row="source"/g) || []).length, 8);
  assert.match(html, /What it can read · 45</);
  assert.match(html, />Show all 45</);
});
test("the real-shaped app list has 34 unused apps including 12 that never read", () => {
  const { apps } = buildAppPractice("forty-eight");
  assert.equal(apps.length, 48);
  assert.equal(apps.filter((app) => !app.lastRead).length, 12);
  assert.equal(
    apps.filter((app) => !app.lastRead || Date.parse(app.lastRead) < Date.now() - 30 * 86_400_000).length,
    34
  );
});
test("service-only practice folds into one account and stays an all-accounts row with three", () => {
  const one = buildAppPractice("service-one").apps[0]!;
  const three = buildAppPractice("service-three").apps[0]!;
  assert.equal(one.sources.length, 1);
  assert.equal(one.sourceAccess[0]!.active_grant_ids.length, 2);
  assert.equal(three.sources.length, 1);
  assert.ok(three.sources.includes("All Gmail accounts"));
});

test("an app with no reads says so in its recent-reading section", async()=>{
 const {RecentReading}=await import("./[grantId]/recent-reading.tsx");
 const html=renderToStaticMarkup(React.createElement(RecentReading,{rows:[],sources:[],offset:0,app:{state:"reading",lastRead:null}}));
 assert.match(html,/What it has read lately/);assert.match(html,/It has not read anything yet\./);
});
test("app and history practice authorize the same sources and reading clocks",async()=>{
 const {practiceHistoryApps,groupAppHistory}=await import("../history/history-apps.ts");
 const {historyPracticeSources}=await import("../history/practice.ts");
 const loaded=buildAppPractice("mixed");const app=loaded.apps[0]!;
 assert.deepEqual(app.sourceAccess.map(source=>source.source.connection_id).sort(),practiceHistoryApps("mixed")[0]!.sourceAccess.map(source=>source.source.connection_id).sort());
 assert.equal(loaded.readingHistory.mode,"days");if(loaded.readingHistory.mode!=="days") { throw Error("mode"); }
 const rows=groupAppHistory(loaded.readingHistory.data,[app]);
 assert.equal(app.lastRead,rows[0]!.last_at);
 for(const source of app.sourceAccess) { assert.equal(source.last_read_at,rows[0]!.sources.find(read=>read.connection_id===source.source.connection_id)?.last_at); }
 const html=renderToStaticMarkup(React.createElement(AppPage,{app,recent:{rows,sources:historyPracticeSources(),offset:0}}));
 const list=renderToStaticMarkup(React.createElement(AppAccessList,{ now: Date.now(), apps:[app]}));
 assert.match(html, /href="\/activity\/day\?/);
 assert.ok(list.includes("read "));
 assert.ok(html.includes("What it has read lately"));
});

test("a verified app’s page says which host DataConnect checked and does not lead with Remove access", () => {
  const app = { ...buildAppPractice("one").apps[0]!, verified: true, verifiedHost: "chatgpt.com", state: "reading" as const };
  const html = renderToStaticMarkup(React.createElement(AppPage, { app }));
  assert.match(html, /DataConnect checked this app’s details at chatgpt\.com\./);
  assert.doesNotMatch(html, /couldn.t confirm|verified/i);
  assert.ok(html.indexOf("DataConnect checked") < html.indexOf("What it can read"));
  assert.ok(html.indexOf("What it can read") < html.indexOf("Remove access"), "Remove access is not the first thing under the title");
});

test("a self-named app shows its known host and offers removal beside it", () => {
  const app = { ...buildAppPractice("app-unverified").apps[0]!, state: "reading" as const };
  assert.equal(app.verified, false);
  const html = renderToStaticMarkup(React.createElement(AppPage, { app }));
  assert.match(html, /This app gave its own name\. When you approved it, it went back to chatgpt\.com\./);
  assert.doesNotMatch(html, /DataConnect checked|not confirmed|runs this app|access goes/);
  assert.ok(html.indexOf("When you approved it, it went back to") < html.indexOf("Remove access"));
  assert.ok(html.indexOf("Remove access") < html.indexOf("What it can read"));
});

test("a bare Technical details label fails the plain-words guard", () => {
  assert.throws(
    () => plain(React.createElement("div", null, React.createElement("h2", { id: "technical" }, "Technical details"))),
    /outside a link or a sentence pointing to it/
  );
});
test("a Technical details heading ending in a period fails the plain-words guard", () => {
  assert.throws(
    () => plain(React.createElement("div", null, React.createElement("h2", null, "Technical details."))),
    /outside a link or a sentence pointing to it/
  );
});
test("a bare Technical details sentence fails the plain-words guard", () => {
  assert.throws(
    () => plain(React.createElement("div", null, React.createElement("p", null, "Technical details."))),
    /outside a link or a sentence pointing to it/
  );
});
test("the shared Technical details link passes the plain-words guard", () => {
  const text = plain(React.createElement("div", null, React.createElement("a", { href: "/apps/a/technical" }, "Technical details")));
  assert.doesNotMatch(text, /details/i);
});
test("the folded section label passes the plain-words guard", () => {
  const text = plain(React.createElement("div", null, React.createElement("summary", null, "Technical details")));
  assert.doesNotMatch(text, /details/i);
});
test("a link with extra words fails the plain-words guard", () => {
  assert.throws(
    () => plain(React.createElement("div", null, React.createElement("a", { href: "/apps/a/technical" }, "Open Technical details"))),
    /outside a link or a sentence pointing to it/
  );
});
test("valid prose split by inline markup fails the plain-words guard", () => {
  assert.throws(
    () => plain(React.createElement("div", null, React.createElement("p", null, "See ", React.createElement("strong", null, "Technical details"), " for the ids."))),
    /outside a link or a sentence pointing to it/
  );
});
test("a sentence pointing to Technical details fails the plain-words guard", () => {
  assert.throws(
    () => plain(React.createElement("div", null, React.createElement("p", null, "See Technical details for the ids."))),
    /outside a link or a sentence pointing to it/
  );
});
test("a link split by inline markup fails the plain-words guard", () => {
  assert.throws(
    () => plain(React.createElement("div", null, React.createElement("a", { href: "/apps/a/technical" }, React.createElement("span", null, "Technical"), " details"))),
    /split across elements/
  );
});
test("Technical details split across two blocks fails the plain-words guard", () => {
  assert.throws(
    () => plain(React.createElement("div", null, React.createElement("p", null, "Technical "), React.createElement("p", null, "details"))),
    /split across elements/
  );
});
test("a misused Technical details inside a folded section still fails the plain-words guard", () => {
  const fold = React.createElement("details", null, React.createElement("summary", null, "Technical details"), React.createElement("h2", null, "Technical details"));
  assert.throws(() => plain(React.createElement("div", null, fold)), /outside a link or a sentence pointing to it/);
});
test("a sentence ending under Technical details passes the plain-words guard", () => {
  assert.match(plain(React.createElement("p", null, "What it recorded is under Technical details.")), /What it recorded is under \./);
  assert.throws(() => plain(React.createElement("h2", null, "Under Technical details.")), /outside a link or a sentence pointing to it/);
});
test("an app’s page lists its approvals inside it and folds the older ones", () => {
  const base = buildAppPractice("one").apps[0]!;
  const row = (id: string, issued: string) => ({ ...base.sourceAccess[0]!, source: { ...base.sourceAccess[0]!.source, connection_id: id }, first_issued_at: issued });
  const app = {
    ...base, verified: true, verifiedHost: "chatgpt.com", state: "reading" as const, offset: 0,
    sourceAccess: [row("a", "2026-12-04T10:00:00Z"), row("b", "2026-12-04T10:05:00Z"), row("c", "2026-11-20T09:00:00Z"), row("d", "2026-10-02T09:00:00Z")],
  };
  const html = renderToStaticMarkup(React.createElement(AppPage, { app }));
  assert.match(html, /Allowed Dec\u00a04(,\u00a02026)?, 2 data sources/);
  assert.doesNotMatch(html, /Allowed Nov\u00a020|Allowed Oct\u00a02/);
  assert.match(html, /2 earlier approvals/);
});
