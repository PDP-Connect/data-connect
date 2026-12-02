// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { groupAppHistory } from "../history/history-apps.ts";
import { appSourceCount } from "./unused-apps.ts";
import type { AppAccess as Registration } from "../lib/ref-client.ts";
import { type AppAccess, appSourceNamer, deriveAppReadingView, groupGrantAccessByApp, UNKNOWN_APP_NAME } from "./app-access.ts";

function registration(id = "one", patch: Partial<Registration> = {}): Registration {
  return {
    client_id: id,
    client_name: "ChatGPT",
    return_host: "chatgpt.com",
    returns_to_this_computer: false,
    domain_control_verified: true,
    reads_last_7_days: 0,
    sources: [
      {
        source: { kind: "connector", id: "gmail", connector_id: "gmail", connection_id: "mail" },
        kinds: ["messages"],
        in_force: true,
        first_issued_at: "2026-01-01T00:00:00Z",
        expires_at: null,
        stopped_at: null,
        stopped_reason: null,
        last_read_at: null,
        grant_ids: [id],
        active_grant_ids: [id],
        package_ids: [],
      },
    ],
    ...patch,
  };
}
test("inventory-aware app count excludes retired connections and includes service permissions", () => {
  const inventory = new Map(Array.from({ length: 34 }, (_, index) => [`source-${index}`, `Source ${index}`]));
  const [source] = registration().sources;
  assert.ok(source);
  const sources: Registration["sources"] = [...inventory.keys(), "retired"].map(id => ({ ...source, source: { ...source.source, connection_id: id } }));
  for (let i = 0; i < 5; i++) sources.push({ ...source, source: { ...source.source, id: `missing-${i}`, connector_id: `missing-${i}`, connection_id: null } });
  const [app] = groupGrantAccessByApp([
    registration("one", { sources: sources.slice(0, 20) }),
    registration("two", { sources: sources.slice(20) }),
  ], Date.now(), [], inventory);
  assert.ok(app);
  assert.equal(appSourceCount(app), 39);
});
test("Apps shortens a 500-character name without merging distinct registrations", () => {
  const prefix = "W".repeat(499);
  const apps = groupGrantAccessByApp([
    registration("one", { client_name: prefix + "a" }),
    registration("two", { client_name: prefix + "b" }),
  ]);
  assert.deepEqual(apps.map(({ name }) => name), Array(2).fill(`${"W".repeat(59)}…`));
  assert.deepEqual(apps.map(({ clientIds }) => clientIds), [["one"], ["two"]]);
});

test("removing the last active source switches to the stopped app view immediately", () => {
  const [app] = groupGrantAccessByApp([registration()]) as [AppAccess];
  const removal = JSON.stringify(app.sourceAccess[0]!.source);
  const current = deriveAppReadingView(app, [removal]);
  assert.deepEqual(current.currentRows, []);
  assert.equal(current.reading, false);
  assert.equal(current.showRemoveAll, false);
  assert.equal(current.stopped, true);
  assert.equal(current.justRemoved, true);
  assert.equal(current.lastSourceRemoved, true);
  assert.equal(deriveAppReadingView(app, ["all"]).lastSourceRemoved, false);
});

test("removing one of two active sources leaves only the other readable", () => {
  const first = registration();
  const [mail] = first.sources as [(typeof first.sources)[number]];
  const [app] = groupGrantAccessByApp([{ ...first, sources: [mail, {
    ...mail, source: { ...mail.source, id: "photos", connector_id: "photos", connection_id: "photos-first" },
  }] }]) as [AppAccess];
  const current = deriveAppReadingView(app, [JSON.stringify(mail.source)]);
  assert.equal(current.reading, true);
  assert.equal(current.showRemoveAll, true);
  assert.equal(current.stopped, false);
  assert.deepEqual(current.currentRows.map(row => row.source.connection_id), ["photos-first"]);
});

test("address-derived names keep different products on one host separate", () => {
  const apps = groupGrantAccessByApp([
    registration("https://tools.example/one", { client_name: "tools.example", client_name_source: "client_id" }),
    registration("https://tools.example/two", { client_name: "tools.example", client_name_source: "client_id" }),
    registration("https://chatgpt.com/chat", { client_name: "ChatGPT" }),
    registration("https://chatgpt.com/other", { client_name: "ChatGPT" }),
    registration("https://chatgpt.com/codex", { client_name: "Codex" }),
  ]);
  assert.equal(apps.length, 4);
  assert.equal(apps.find((a) => a.name === "ChatGPT")?.clientIds.length, 2);
  assert.equal(apps.filter((a) => a.name === "tools.example").length, 2);
});

test("same name AND return host merge, preserving every old permission address", () => {
  const rows = groupGrantAccessByApp([
    registration(),
    registration("two"),
    registration("three", { return_host: "lookalike.example" }),
  ]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0]?.grantIds, ["one", "two"]);
  assert.equal(rows[0]?.sourceAccess.length, 1);
  assert.ok(rows.find((app) => app.grantIds.includes("two"))?.clientIds.includes("two"));
});
test("loopback shares this computer; missing address groups by name; fully unnamed stands alone", () => {
  const rows = groupGrantAccessByApp([
    registration("a", { returns_to_this_computer: true, return_host: "localhost" }),
    registration("b", { returns_to_this_computer: true, return_host: "127.0.0.1" }),
    registration("c", { return_host: null }),
    registration("d", { return_host: null }),
    registration("e", { client_name: "", return_host: null }),
    registration("f", { client_name: "", return_host: null }),
    registration("g", { client_name: "" }),
  ]);
  assert.equal(rows.length, 5);
  assert.equal(rows.filter((row) => row.name === UNKNOWN_APP_NAME).length, 2);
  assert.ok(rows.some((row) => row.name === "chatgpt.com"));
});
test("expiry overrides in force; an event outcome is never an input", () => {
  const item = registration();
  item.sources[0]!.expires_at = "2026-01-02T00:00:00Z";
  assert.equal(groupGrantAccessByApp([item], Date.parse("2026-01-03"))[0]?.state, "stopped");
  item.sources[0]!.expires_at = null;
  assert.equal(groupGrantAccessByApp([item])[0]?.state, "reading");
  item.sources[0]!.in_force = false;
  assert.equal(groupGrantAccessByApp([item])[0]?.state, "stopped");
});
test("every merged registration must be verified; kinds union without mutating input", () => {
  const a = registration();
  const b = registration("two", { domain_control_verified: false });
  b.sources[0]!.kinds = ["threads"];
  const before = structuredClone([a, b]);
  const app = groupGrantAccessByApp([a, b])[0]!;
  assert.equal(app.verified, false);
  assert.deepEqual(app.sourceAccess[0]?.kinds, ["messages", "threads"]);
  assert.deepEqual([a, b], before);
});
test("waiting requests use the same app identity without claiming permission", () => {
  const rows = groupGrantAccessByApp([registration()], Date.now(), [
    {
      object: "approval",
      approval_id: "request",
      batch: false,
      kind: "consent",
      created_at: "2026-11-25T00:00:00Z",
      client_id: "one",
    },
  ]);
  assert.equal(rows.filter((row) => row.state === "waiting").length, 1);
  const waiting = rows.find((row) => row.state === "waiting");
  assert.equal(waiting?.name, "ChatGPT");
  assert.deepEqual(waiting?.grantIds, []);
});
test("connection names and the all-sources phrase come only from a complete inventory", () => {
  const names = new Map([["mail", "Gmail (work)"]]);
  const [app] = groupGrantAccessByApp([registration()], Date.now(), [], names);
  assert.deepEqual(app?.sources, ["Gmail (work)"]);
  assert.equal(app?.readsAllSources, true);
  names.set("personal-mail", "Gmail (personal)");
  assert.equal(groupGrantAccessByApp([registration()], Date.now(), [], names)[0]?.readsAllSources, false);
});

test("the app counts distinct connections even when the names are identical", () => {
  const registrations = [registration()];
  const first = registrations[0]!;
  first.sources = [
    { ...first.sources[0]!, source: { ...first.sources[0]!.source, connection_id: "one" } },
    { ...first.sources[0]!, source: { ...first.sources[0]!.source, connection_id: "two" } },
  ];
  const app = groupGrantAccessByApp(registrations)[0]!;
  assert.deepEqual(app.sources, ["Gmail"]);
  assert.equal(appSourceCount(app), 2);
});

test("all-data access has one row per inventory source including service-wide duplicates", () => {
  const row = registration(); const [base]=row.sources; assert.ok(base);
  row.sources=[base,{...base,source:{...base.source,connection_id:null},all_accounts:true,connection_ids:["mail","other"],kinds:["threads"]},{...base,source:{...base.source,connection_id:"other"}}];
  const [app]=groupGrantAccessByApp([row],Date.now(),[],new Map([["mail","Gmail work"],["other","Gmail personal"]]));
  assert.equal(app?.readsAllSources,true);
  assert.equal(app?.sourceAccess.length,2);
  assert.equal(app?.sources.length,2);
  assert.ok(app?.sourceAccess.every(source=>!source.all_accounts));
});
test("service-wide access replaces accounts and only says all with several visible accounts", () => {
  const row=registration();const [base]=row.sources; assert.ok(base);
  row.sources=[base,{...base,source:{...base.source,connection_id:null},all_accounts:true,connection_ids:["mail","other"],kinds:["threads"]}];
  const names=new Map([["mail","Gmail work"],["other","Gmail personal"],["outside","Spotify"]]);
  const [app]=groupGrantAccessByApp([row],Date.now(),[],names);
  assert.equal(app?.sourceAccess.length,1);
  assert.ok(app);assert.equal(appSourceCount(app),2);
  assert.equal(app?.sourceAccess[0]?.name,"All Gmail accounts");
  names.delete("other");
  const [single]=groupGrantAccessByApp([row],Date.now(),[],names);
  assert.equal(single?.sourceAccess.length,1);
  assert.equal(single?.sourceAccess[0]?.name,"Gmail work");
});

test("stopped service-wide access never widens an active single-account permission",()=>{
 const row=registration();const [base]=row.sources;assert.ok(base);
 row.sources=[base,{...base,in_force:false,kinds:["threads"],source:{...base.source,connection_id:null},all_accounts:true,connection_ids:["mail","other"],active_grant_ids:[]}];
 const [app]=groupGrantAccessByApp([row],Date.now(),[],new Map([["mail","Gmail work"],["other","Gmail personal"],["outside","Spotify"]]));
 assert.ok(app);const current=app.sourceAccess.filter(source=>source.in_force);
 assert.equal(current.length,1);assert.equal(current[0]?.source.connection_id,"mail");
 assert.deepEqual(current[0]?.kinds,["messages"]);
});

// Round 8 B1: "can read" lists only what an active grant allows; a stopped or expired sibling adds nothing.
test("kinds from an expired grant never join the kinds an active grant can read", () => {
  const active = registration("active");
  active.sources[0]!.kinds = ["owned_games"];
  const expired = registration("old");
  expired.sources[0]!.kinds = ["steam_profile"];
  expired.sources[0]!.expires_at = "2026-01-02T00:00:00Z";
  const now = Date.parse("2026-02-01");
  assert.deepEqual(groupGrantAccessByApp([active, expired], now)[0]?.sourceAccess[0]?.kinds, ["owned_games"]);
  assert.deepEqual(groupGrantAccessByApp([expired, active], now)[0]?.sourceAccess[0]?.kinds, ["owned_games"]);
  const second = registration("second");
  second.sources[0]!.kinds = ["steam_profile"];
  assert.deepEqual(groupGrantAccessByApp([active, second], now)[0]?.sourceAccess[0]?.kinds, ["owned_games", "steam_profile"]);
});

test("an app lists equivalent grant sources once across registrations", () => {
  const bare = registration("bare");
  const registry = registration("registry");
  const [row] = registry.sources;
  assert.ok(row);
  row.source.id = "https://registry.pdpp.dev/connectors/gmail";
  row.source.connector_id = null;
  const [app] = groupGrantAccessByApp([bare, registry]);
  assert.deepEqual(app?.sources, ["Gmail"]);
  assert.deepEqual(app?.sourceAccess[0]?.active_grant_ids, ["bare", "registry"]);
});

test("app access uses the installed connector's display name", () => {
  const app = registration();
  const [row] = app.sources;
  assert.ok(row);
  row.source.id = "https://registry.pdpp.dev/connectors/heb";
  row.source.connector_id = null;
  row.connector_display_name = "H-E-B";
  const [access] = groupGrantAccessByApp([app]);
  assert.deepEqual(access?.sources, ["H-E-B"]);
});

test("the legacy owner key stays in Activity and is excluded from app access", () => {
  const label = "PDPP Polyfill Owner Bootstrap";
  const owner = registration("pdpp-polyfill-owner-bootstrap", { client_name: label, return_host: null });
  const app = registration("unrelated-app", { client_name: label, return_host: null });
  assert.deepEqual(groupGrantAccessByApp([owner, app]).map(({ clientIds }) => clientIds), [["unrelated-app"]]);
  const activity = groupGrantAccessByApp([owner, app], undefined, [], undefined, { includeOwnerKey: true });
  const reads = [owner, app].map(({ client_id }) => ({
    client_id, day: "2026-01-01", reads: 1, across_sources: 1, sources: [], last_at: null, permission_refusals: 0,
  }));
  const named = groupAppHistory(reads, activity);
  assert.equal(named.find((row) => row.client_id === owner.client_id)?.app.name, "You (owner key)");
  assert.equal(named.find((row) => row.client_id === app.client_id)?.app.name, label);
});

test("an app's access names each account once when its permissions overlap", () => {
  const row = registration();
  const [base] = row.sources;
  assert.ok(base);
  row.sources = [
    { ...base, source: { ...base.source, id: "usaa", connector_id: "usaa", connection_id: "mail" } },
    { ...base, source: { ...base.source, id: "usaa", connector_id: "usaa", connection_id: null }, all_accounts: true, connection_ids: ["mail", "other"] },
  ];
  const names = new Map([["mail", "USAA - Household"], ["other", "USAA - Savings"], ["unshared", "Contacts"]]);
  const [app] = groupGrantAccessByApp([row], Date.now(), [], names);
  assert.deepEqual(app?.sources, ["USAA - Household", "USAA - Savings"]);
  assert.equal(app?.sourceAccess[0]?.source.connection_id, null, "removing service-wide access keeps its existing scope");
});


test("package naming prefers the account name and falls back to the installed service name", () => {
  const name = appSourceNamer([{ connector_id: "gmail", display_name: "Gmail" }]);
  const source = { kind: "connector", id: "gmail", connection_id: "opaque-account-id" } as const;
  assert.equal(name(source, new Map([["opaque-account-id", "Personal mail"]])), "Personal mail");
  assert.equal(name(source, new Map()), "Gmail");
});

test("a removed last source is absent from current access when the inventory is empty", () => {
  const [app] = groupGrantAccessByApp([registration()], Date.now(), [], new Map());
  assert.deepEqual(app?.sourceAccess, []);
  assert.deepEqual(app?.sources, []);
});

test("a removed source with no expiry does not make the app's expiry indefinite", () => {
  const base = registration();
  const survivor = { ...base.sources[0]!, expires_at: "2026-12-02T00:00:00Z" };
  const removed = {
    ...base.sources[0]!,
    source: { kind: "connector" as const, id: "photos", connector_id: "photos", connection_id: "photos-old" },
    expires_at: null,
  };
  const [app] = groupGrantAccessByApp([{ ...base, sources: [survivor, removed] }], Date.parse("2026-11-30T00:00:00Z"), [], new Map([["mail", "Gmail work"]])) as [AppAccess];
  assert.equal(app?.state, "reading");
  assert.equal(app?.expiresAt, "2026-12-02T00:00:00Z");
});

test("a removed source with a later expiry does not set the app's expiry", () => {
  const base = registration();
  const survivor = { ...base.sources[0]!, expires_at: "2026-12-02T00:00:00Z" };
  const removed = {
    ...base.sources[0]!,
    source: { kind: "connector" as const, id: "photos", connector_id: "photos", connection_id: "photos-old" },
    expires_at: "2026-12-05T00:00:00Z",
  };
  const [app] = groupGrantAccessByApp([{ ...base, sources: [survivor, removed] }], Date.parse("2026-11-30T00:00:00Z"), [], new Map([["mail", "Gmail work"]])) as [AppAccess];
  assert.equal(app?.state, "reading");
  assert.equal(app?.expiresAt, "2026-12-02T00:00:00Z");
});

test("app and setup guidance use US spelling of recognize", async () => {
  const { readFile } = await import("node:fs/promises");
  const apps = await readFile(new URL("./apps-groups.tsx", import.meta.url), "utf8");
  const setup = await readFile(new URL("../lib/source-setup-presentation.ts", import.meta.url), "utf8");
  assert.doesNotMatch(apps, /recognis/i);
  assert.doesNotMatch(setup, /recognis/i);
});

test("inventory retains service access in counts and detail rows", () => {
  const [source] = registration().sources;
  assert.ok(source);
  const [app] = groupGrantAccessByApp([registration("one", { sources: [source, { ...source, source: { ...source.source, id: "other", connector_id: "other", connection_id: null } }] })], Date.now(), [], new Map([["mail", "Mail"]]));
  assert.ok(app);
  assert.equal(appSourceCount(app), 2);
  assert.equal(deriveAppReadingView(app, []).currentRows.length, 2);
});


test("active service access survives inventory and stays removable", () => {
  const base = registration();
  const [source] = base.sources;
  assert.ok(source);
  const service = { ...source, source: { ...source.source, connection_id: null }, all_accounts: false, last_read_at: "2026-11-30T12:00:00Z" };
  const removed = { ...source, source: { ...source.source, connection_id: "gone" }, last_read_at: "2026-12-01T12:00:00Z" };
  const inventory = new Map([["mail", "Mail"], ["mail2", "Mail 2"]]);
  for (const sources of [[service], [service, removed]]) {
    const [app] = groupGrantAccessByApp([{ ...base, sources }], Date.parse("2026-12-02T00:00:00Z"), [], inventory) as [AppAccess];
    const view = deriveAppReadingView(app, []);
    assert.equal(app.state, "reading");
    assert.equal(app.status, null);
    assert.equal(view.showRemoveAll, true);
    assert.equal(view.currentRows.length, 1);
    assert.equal(app.sourceAccess.length, 1);
    assert.equal(app.sourceAccess[0]?.source.connection_id, null);
    assert.deepEqual(app.sources, ["Gmail"]);
    assert.equal(appSourceCount(app), 1);
    assert.equal(app.lastRead, service.last_read_at);
  }
  const [stopped] = groupGrantAccessByApp([{ ...base, sources: [removed] }], Date.parse("2026-12-02T00:00:00Z"), [], inventory) as [AppAccess];
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.status, "Removed");
  assert.deepEqual(stopped.sourceAccess, []);
  assert.equal(deriveAppReadingView(stopped, []).showRemoveAll, false);
});
