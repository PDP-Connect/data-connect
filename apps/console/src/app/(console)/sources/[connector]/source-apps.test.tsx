// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { before, mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppAccess as Registration } from "../../lib/ref-client.ts";
import { groupGrantAccessByApp } from "../../apps/app-access.ts";
import { AppAccessList } from "../../apps/app-access-list.tsx";
Object.assign(globalThis, { React });
let ownerClients: unknown[] = [];
let bearers: unknown[] = [];
let signInOn = true;
before(async () => {
  const refClient = await import("../../lib/ref-client.ts");
  mock.module("../../lib/ref-client.ts", {
    namedExports: {
      ...refClient,
      listOwnerIssuedClients: async () => ({ data: ownerClients, has_more: false }),
    },
  });
});
mock.module(new URL("../../settings/owner-sessions-data.ts", import.meta.url).href, {
  namedExports: {
    loadOwnerSessionInventory: async () => ({ enabled: signInOn, isAdmin: true, sessions: [], bearers }),
  },
});
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", { namedExports: { headers: async () => new Headers({ "accept-language": "en-US" }), cookies: async () => ({ get: () => undefined }) } });

const grant = (id: string, issued: string): Registration["sources"][number] => ({
  source: { kind: "connector", id: "gmail", connector_id: "gmail", connection_id: "mail" },
  kinds: ["messages"],
  in_force: true,
  first_issued_at: issued,
  expires_at: null,
  stopped_at: null,
  stopped_reason: null,
  last_read_at: null,
  grant_ids: [id],
  active_grant_ids: [id],
  package_ids: [],
});
const registration = (clientId: string, patch: Partial<Registration> = {}): Registration => ({
  client_id: clientId,
  client_name: "Claude",
  return_host: "claude.ai",
  return_host_from: "web_redirect",
  returns_to_this_computer: false,
  domain_control_verified: false,
  reads_last_7_days: 0,
  sources: [grant(`${clientId}-grant`, "2026-11-01T00:00:00Z")],
  ...patch,
});
const render = async (registrations: Registration[]) => {
  const { SourceAppsList } = await import("./source-apps.tsx");
  return renderToStaticMarkup(React.createElement(SourceAppsList, { language: "en-US", apps: groupGrantAccessByApp(registrations), connectionId: "mail" }));
};
const rows = (html: string) => html.match(/href="\/apps\//g)?.length ?? 0;
const claude = (path: string, name: string, patch: Partial<Registration> = {}) =>
  registration(`https://claude.ai/oauth/${path}`, { client_name: name, domain_control_verified: true, ...patch });
const unconfirmedClaude = (count: number, patch: Partial<Registration> = {}) =>
  Array.from({ length: count }, (_, index) => registration(`cli_${index}`, patch));

test("two grants from one app are one row on a data source's page", async () => {
  const twoGrants = claude("claude-code-client-metadata", "Claude Code", {
    sources: [grant("g1", "2026-11-01T00:00:00Z"), grant("g2", "2026-11-09T00:00:00Z")],
  });
  assert.equal(rows(await render([twoGrants])), 1);
});

test("two verified documents at one address are two rows, each showing that its address was verified", async () => {
  const html = await render([claude("claude-code-client-metadata", "Claude Code"), claude("mcp-oauth-client-metadata", "Claude")]);
  assert.equal(rows(html), 2);
  assert.equal(html.match(/Connected through claude\.ai · verified/g)?.length, 2);
  assert.match(html, />Claude Code</);
  assert.match(html, />Claude</);
  assert.doesNotMatch(html, /Another app also calls itself/);
});

test("fourteen registrations share a row with their known host and connection count", async () => {
  const html = await render(unconfirmedClaude(14));
  assert.equal(rows(html), 1);
  assert.match(html, /Connected through claude\.ai · 14 connections/);
  assert.doesNotMatch(html, /· verified|not confirmed/);
  assert.doesNotMatch(html, /Another app also calls itself/);
});

test("a same-name registration returning elsewhere gets its own row and the warning; a verified one is unchanged", async () => {
  const html = await render([
    ...unconfirmedClaude(3),
    registration("cli_other", { return_host: "lookalike.example" }),
    claude("mcp-oauth-client-metadata", "Claude"),
  ]);
  assert.equal(rows(html), 3);
  assert.match(html, /Connected through claude\.ai · 3 connections/);
  // Only the one that returns somewhere other than the verified app's address is warned about.
  assert.equal(html.match(/Another app also calls itself Claude\./g)?.length, 1);
  assert.match(html, /Connected through lookalike\.example(?! · verified)/);
  assert.equal(html.match(/Connected through claude\.ai · verified/g)?.length, 1);
});

test("the data source page previews the three most recent apps and links to the Apps page filtered to this data source, which lists all rows from the same inventory", async () => {
  // Issued dates set the recency order: Claude Code, Claude, the unconfirmed
  // registrations (2026-11-01, the fixture default), then the lookalike and Archive Reader.
  const inventory = [
    claude("claude-code-client-metadata", "Claude Code", { sources: [grant("claude-code-grant", "2026-11-04T00:00:00Z")] }),
    claude("mcp-oauth-client-metadata", "Claude", { sources: [grant("claude-grant", "2026-11-03T00:00:00Z")] }),
    ...unconfirmedClaude(14),
    registration("cli_other", { return_host: "lookalike.example", sources: [grant("other-grant", "2026-10-31T00:00:00Z")] }),
    registration("https://archive.example/client.json", {
      client_name: "Archive Reader", return_host: "archive.example", domain_control_verified: true,
      sources: [grant("archive-grant", "2026-10-30T00:00:00Z")],
    }),
  ];
  const apps = groupGrantAccessByApp(inventory).filter((app) => app.state === "reading");
  const { SourceAppsList } = await import("./source-apps.tsx");
  const source = new JSDOM(renderToStaticMarkup(React.createElement(SourceAppsList, { language: "en-US", apps, connectionId: "mail" }))).window.document;
  const list = new JSDOM(renderToStaticMarkup(React.createElement(AppAccessList, { language: "en-US", apps, now: Date.parse("2026-12-05T00:00:00Z") }))).window.document;
  const read = (document: Document) => [...document.querySelectorAll('a[href^="/apps/"]')].map((link) => link.textContent);
  const hrefs = (document: Document) => [...document.querySelectorAll('a[href^="/apps/"]')].map((link) => link.getAttribute("href"));
  assert.equal(read(source).length, 3);
  assert.equal(read(list).length, 5);
  const allApps = source.querySelectorAll('a[href="/apps?source=mail"]');
  assert.equal(allApps.length, 1);
  assert.equal(allApps[0]?.textContent, "All 5 apps");
  assert.equal(allApps[0]?.querySelector(".rr-g-row__second"), null);
  const exactlyThree = new JSDOM(await render(inventory.slice(0, -2))).window.document;
  assert.equal(read(exactlyThree).length, 3);
  assert.equal(exactlyThree.querySelector('a[href="/apps?source=mail"]')?.textContent, "All 3 apps");
  // The preview rows are Apps rows from the same inventory, with two
  // older apps left to the full list. The two pages
  // order rows by different rules, so this is a set relation, not a prefix.
  assert.ok(hrefs(source).every((href) => hrefs(list).includes(href)));
  assert.equal(hrefs(list).filter((href) => !hrefs(source).includes(href)).length, 2);
  // Each line below is decided by the shared row rules: a page may add its own detail after them but not change them.
  // The lookalike's lines appear only on the Apps page, because its row is
  // the one the preview leaves out.
  for (const [phrase, sourceCount, listCount] of [
    [/Connected through claude\.ai · verified/g, 2, 2],
    [/Connected through claude\.ai · 14 connections/g, 1, 1],
    [/Connected through lookalike\.example(?! · verified)/g, 0, 1],
    [/Another app also calls itself Claude\./g, 0, 1],
  ] as const) {
    assert.equal(source.body.textContent?.match(phrase)?.length ?? 0, sourceCount, String(phrase));
    assert.equal(list.body.textContent?.match(phrase)?.length ?? 0, listCount, String(phrase));
  }
  const names = (rowLinks: (string | null)[]) => rowLinks.map((text) => ["Claude Code", "Claude", "Archive Reader"].find((name) => text?.startsWith(name) && !(name === "Claude" && text.startsWith("Claude Code"))));
  // The preview is in recency order; the Apps page adds the lookalike and Archive Reader.
  assert.deepEqual(names(read(source)), ["Claude Code", "Claude", "Claude"]);
  assert.deepEqual([...names(read(list))].sort(), ["Archive Reader", "Claude", "Claude", "Claude", "Claude Code"]);
});

test("the source preview and its All apps link count verified sign-ins as one app", async () => {
  const source = new JSDOM(await render([
    claude("first-sign-in", "Claude"),
    claude("second-sign-in", "Claude"),
    registration("weather", { client_name: "Weather Reader", return_host: "weather.example" }),
    registration("archive", { client_name: "Archive Reader", return_host: "archive.example" }),
  ])).window.document;
  const rows = [...source.querySelectorAll('a[href^="/apps/"]')];
  assert.equal(rows.length, 3);
  for (const name of ["Claude", "Weather Reader", "Archive Reader"]) {
    assert.equal(rows.filter((row) => row.textContent?.startsWith(name)).length, 1, name);
  }
  assert.equal(source.querySelector('a[href="/apps?source=mail"]')?.textContent, "All 3 apps");
});

test("removal uses the exact source Apps rows and formatted names, excluding another connection", async () => {
  const { appsReadingSource, presentSourceApps, sourceRemovalAppNames, SourceAppsList } = await import("./source-apps.tsx");
  const registrations = [
    claude("one-client-id", "Claude"),
    claude("another-client-id", "Claude"),
    registration("another-source-client", {
      client_name: "Other Reader",
      sources: [{ ...grant("other-grant", "2026-11-05T00:00:00Z"), source: { kind: "connector", id: "gmail", connector_id: "gmail", connection_id: "other" } }],
    }),
  ];
  const appAccess = appsReadingSource(registrations, new Map([["mail", "Gmail"], ["other", "Other account"]]), "mail");
  assert.ok(appAccess);
  const names = sourceRemovalAppNames({ scoped: presentSourceApps(appAccess, "mail"), full: [], fullUnknown: false });
  const html = renderToStaticMarkup(React.createElement(SourceAppsList, { language: "en-US", apps: appAccess, connectionId: "mail" }));
  const document = new JSDOM(html).window.document;
  assert.deepEqual(names, ["Claude"]);
  assert.deepEqual(names, [...document.querySelectorAll("a[href^='/apps/'] .rr-g-row__name")].map((row) => row.textContent));
  assert.doesNotMatch(document.body.textContent ?? "", /one-client-id|Other Reader/);
  assert.deepEqual(sourceRemovalAppNames({ scoped: presentSourceApps(appAccess, "unrelated"), full: [], fullUnknown: false }), []);
  assert.equal(sourceRemovalAppNames(null), null);
});

test("an inventory that does not hold this data source cannot say who reads it: could not check, never no access", async () => {
  const { appsReadingSource } = await import("./source-apps.tsx");
  const reading = [claude("claude-code-client-metadata", "Claude Code")];
  // Complete inventory: the app that reads "mail" is listed.
  assert.equal(appsReadingSource(reading, new Map([["mail", "Gmail"]]), "mail")?.length, 1);
  // Partial inventory that misses this data source (the source list is still loading or came back short).
  assert.equal(appsReadingSource(reading, new Map([["other", "Other"]]), "mail"), null);
  assert.equal(appsReadingSource(reading, new Map(), "mail"), null);
});

test("an archived entry's apps are listed by name, and with none it says so, with no \"yet\", and offers an app", async () => {
  const { SourceAppsList } = await import("./source-apps.tsx");
  const archived = (apps: ReturnType<typeof groupGrantAccessByApp>) =>
    new JSDOM(renderToStaticMarkup(React.createElement(SourceAppsList, { apps, archived: true, connectionId: "mail", language: "en-US" }))).window.document;
  const reading = archived(groupGrantAccessByApp([registration("claude-app")]).filter((app) => app.state === "reading"));
  assert.deepEqual([...reading.querySelectorAll('a[href^="/apps/"]')].map((link) => link.querySelector(".rr-g-row__name")?.textContent), ["Claude"]);
  const none = archived([]);
  assert.match(none.body.textContent ?? "", /No app can read this\./);
  assert.doesNotMatch(none.body.textContent ?? "", /yet/);
  // The approval chooser offers an archived entry that holds records, so an app can be given it.
  assert.ok(none.querySelector('a[href="/connect-an-app"]'), "it offers to connect an app");
});


test("a scoped approval alone is not full access, a session-only full-access key is listed, and both pages agree", async () => {
  const { classifySourceApps, SourceAppRows } = await import("./source-apps.tsx");
  const { groupFullAccess, loadFullAccess } = await import("../../apps/full-access.ts");
  const registrations = [registration("scoped-client")];
  const apps = groupGrantAccessByApp(registrations);
  // (a) The scoped app's client holds an active (scoped) token and no
  // full-access token: it stays a scoped row, never "full access".
  ownerClients = [{ client_id: "scoped-client", client_name: "Claude", active_token_count: 1, full_access_tokens: [] }];
  bearers = [];
  let full = await loadFullAccess();
  assert.equal(full.incomplete, false);
  let data = classifySourceApps(apps, "mail", full.apps, full.incomplete);
  let html = renderToStaticMarkup(React.createElement(SourceAppRows, { allowed: data.scoped, full: data.full, fullUnknown: data.fullUnknown, archived: false, connectionId: "mail", offset: 0, language: "en-US" }));
  assert.match(html, />Claude</);
  assert.doesNotMatch(html, /Full access|Can read everything/);
  // (b) A full-access key known only from the session key list appears under
  // Full access, beside the scoped app.
  bearers = [{ id: "key-1", clientId: "backup-script", label: "Backup script", createdAt: "2026-12-01T12:00:00Z", expiresAt: null }];
  full = await loadFullAccess();
  data = classifySourceApps(apps, "mail", full.apps, full.incomplete);
  html = renderToStaticMarkup(React.createElement(SourceAppRows, { allowed: data.scoped, full: data.full, fullUnknown: data.fullUnknown, archived: false, connectionId: "mail", offset: 0, language: "en-US" }));
  assert.match(html, /Full access/);
  assert.match(html, />Backup script</);
  assert.match(html, /Can read everything, so it can read this too/);
  assert.match(html, />Claude</);
  assert.doesNotMatch(html, /Connect an app/);
  // With no other app, the page still offers to connect one, and never says that nothing can read this.
  const alone = renderToStaticMarkup(React.createElement(SourceAppRows, { allowed: [], full: data.full, archived: true, connectionId: "mail", offset: 0, language: "en-US" }));
  assert.match(alone, />Backup script</);
  assert.match(alone, /href="\/connect-an-app"/);
  assert.doesNotMatch(alone, /No app can read|Apps that can read this/);
  // (c) Same fixture through the Apps page classification: identical full
  // rows, and the scoped rows are exactly the reading apps it does not promote.
  bearers = [
    { id: "key-1", clientId: "backup-script", label: "Backup script", createdAt: "2026-12-01T12:00:00Z", expiresAt: null },
    { id: "key-2", clientId: "scoped-client", label: "Claude", createdAt: "2026-12-02T12:00:00Z", expiresAt: null },
  ];
  full = await loadFullAccess();
  const appsPage = groupFullAccess(full.apps, apps);
  data = classifySourceApps(apps, "mail", full.apps, full.incomplete);
  assert.deepEqual(data.full.map((app) => app.name).sort(), appsPage.rows.map((app) => app.name).sort());
  assert.deepEqual(
    data.scoped.map((row) => row.hrefId).sort(),
    apps.filter((app) => app.state === "reading" && !appsPage.promoted.has(app.hrefId)).map((app) => app.hrefId).sort(),
  );
  // The promoted app appears once, under Full access, not also as scoped.
  html = renderToStaticMarkup(React.createElement(SourceAppRows, { allowed: data.scoped, full: data.full, fullUnknown: data.fullUnknown, archived: false, connectionId: "mail", offset: 0, language: "en-US" }));
  assert.equal(html.match(/>Claude</g)?.length, 1);
  ownerClients = [];
  bearers = [];
});

test("the source page does not call a source empty while full access is unknown or present", async () => {
  const { SourceApps } = await import("./source-apps.tsx");
  const view = async (data: unknown) => renderToStaticMarkup(await SourceApps({
    connectionId: "mail",
    language: "en-US",
    offset: 0,
    rows: Promise.resolve(data as never),
  }));
  const withFull = await view({ scoped: [], full: [{ id: "backup-script", name: "Backup script", tokens: [{ id: "key-1", createdAt: "2026-12-01T12:00:00Z" }] }], fullUnknown: false });
  assert.match(withFull, /Full access/);
  assert.match(withFull, />Backup script</);
  assert.doesNotMatch(withFull, /No app can read your data yet/);
  const unknown = await view({ scoped: [], full: [], fullUnknown: true });
  assert.match(unknown, /Couldn.t check all full-access apps/);
  assert.doesNotMatch(unknown, /No app can read your data yet/);
  assert.match(await view({ scoped: [], full: [], fullUnknown: false }), /No app can read your data yet/);
});

test("with sign-in off, a client list that says who has full access is a finished check; one that does not say keeps the button", async () => {
  const { classifySourceApps, SourceAppRows } = await import("./source-apps.tsx");
  const { loadFullAccess } = await import("../../apps/full-access.ts");
  const show = async () => {
    const full = await loadFullAccess();
    const data = classifySourceApps([], "mail", full.apps, full.incomplete);
    return renderToStaticMarkup(React.createElement(SourceAppRows, { allowed: data.scoped, full: data.full, fullUnknown: data.fullUnknown, archived: false, connectionId: "mail", offset: 0, language: "en-US" }));
  };
  signInOn = false;
  const client = { client_id: "backup-script", client_name: "Backup script", active_token_count: 1 };
  try {
    ownerClients = [];
    const none = await show();
    assert.doesNotMatch(none, /role="alert"/);
    assert.match(none, /No app can read your data yet\./);

    ownerClients = [{ ...client, full_access_tokens: [{ id: "key", createdAt: "2026-12-01T12:00:00Z" }] }];
    const one = await show();
    assert.doesNotMatch(one, /role="alert"/);
    assert.match(one, />Backup script</);

    ownerClients = [client];
    const unknown = await show();
    assert.match(unknown, /role="alert"/);
    assert.doesNotMatch(unknown, /No app can read/);
    assert.equal(unknown.match(/href="\/connect-an-app"/g)?.length, 1);
  } finally {
    signInOn = true;
    ownerClients = [];
  }
});
