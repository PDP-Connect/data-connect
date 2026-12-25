// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { groupAppHistory } from "../history/history-apps.ts";
import { appSourceCount } from "./unused-apps.ts";
import type { AppAccess as Registration } from "../lib/ref-client.ts";
import { type AppAccess, appActiveConnections, formatAppLastRead, canonicalHost, appApprovals, appSourceNamer, deriveAppReadingView, groupGrantAccessByApp, UNKNOWN_APP_NAME, verifiedAppOrigin } from "./app-access.ts";

function registration(id = "one", patch: Partial<Registration> = {}): Registration {
  return {
    client_id: id,
    client_name: "ChatGPT",
    return_host: "chatgpt.com",
    return_host_from: "web_redirect",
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
/** A registration of the one app named ChatGPT that returns to chatgpt.com and that nobody has confirmed. */
function ofOneApp(id: string, patch: Partial<Registration> = {}): Registration {
  return registration(id, { domain_control_verified: false, ...patch });
}
/** Two verified documents at one address, as claude.ai publishes for Claude Code and for Claude. */
const claudeDocument = (path: string, name: string, patch: Partial<Registration> = {}): Registration =>
  registration(`https://claude.ai/oauth/${path}`, { client_name: name, return_host: "claude.ai", ...patch });
test("inventory-aware app count excludes retired connections and includes service permissions", () => {
  const inventory = new Map(Array.from({ length: 34 }, (_, index) => [`source-${index}`, `Source ${index}`]));
  const [source] = registration().sources;
  assert.ok(source);
  const sources: Registration["sources"] = [...inventory.keys(), "retired"].map(id => ({ ...source, source: { ...source.source, connection_id: id } }));
  for (let i = 0; i < 5; i++) sources.push({ ...source, source: { ...source.source, id: `missing-${i}`, connector_id: `missing-${i}`, connection_id: null } });
  const [app] = groupGrantAccessByApp([
    ofOneApp("one", { sources: sources.slice(0, 20) }),
    ofOneApp("two", { sources: sources.slice(20) }),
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

test("removing all access hides what the page showed then, and access approved since is shown", () => {
  const removed = ["all", "grant:one"];
  const [ended] = groupGrantAccessByApp([ofOneApp("one")]) as [AppAccess];
  assert.equal(deriveAppReadingView(ended, removed).reading, false);
  const [again] = groupGrantAccessByApp([ofOneApp("two")]) as [AppAccess];
  assert.equal(deriveAppReadingView(again, removed).reading, true);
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

test("each verified identity document is its own app, named by what that document says, even at one address", () => {
  const apps = groupGrantAccessByApp([
    claudeDocument("claude-code-client-metadata", "Claude Code"),
    claudeDocument("mcp-oauth-client-metadata", "Claude"),
    registration("https://tools.example/one", { client_name: "tools.example", client_name_source: "client_id" }),
    registration("https://tools.example/two", { client_name: "tools.example", client_name_source: "client_id" }),
  ]);
  assert.equal(apps.length, 4);
  assert.deepEqual(apps.filter((a) => a.verifiedHost === "claude.ai").map((a) => a.name).sort(), ["Claude", "Claude Code"]);
  assert.ok(apps.every((app) => app.verified && app.clientIds.length === 1));
  assert.equal(apps.filter((a) => a.verifiedHost === "tools.example").length, 2);
  assert.ok(apps.filter((a) => a.verifiedHost === "tools.example").every((a) => a.name === "tools.example"));
});

test("a verified app keeps its registered return place separate from the place it was checked", () => {
  const rows = [
    registration("https://identity.example.test/one", { return_host: "return.example.test", return_host_from: "web_redirect" }),
    registration("https://identity.example.test/two", { return_host: "ignored.example.test", return_host_from: "other_redirect" }),
    registration("https://identity.example.test/three", { return_host: "identity.example.test", return_host_from: "client_id" }),
    registration("https://identity.example.test/four", { return_host: "127.0.0.1", return_host_from: "web_redirect", returns_to_this_computer: true }),
  ];
  const apps = groupGrantAccessByApp(rows);
  const shown = (row: Registration) => apps.find((app) => app.clientIds[0] === row.client_id);
  assert.equal(shown(rows[0]!)?.verifiedHost, "identity.example.test");
  assert.equal(shown(rows[0]!)?.place, "identity.example.test");
  assert.equal(shown(rows[0]!)?.registeredReturnHost, "return.example.test");
  assert.equal(shown(rows[1]!)?.registeredReturnHost, undefined);
  assert.equal(shown(rows[2]!)?.registeredReturnHost, undefined);
  assert.equal(shown(rows[3]!)?.registeredReturnHost, "this computer");
});

test("several grants of one verified document are one app that keeps every grant", () => {
  const id = "https://claude.ai/oauth/claude-code-client-metadata";
  const base = claudeDocument("claude-code-client-metadata", "Claude Code");
  const [row] = base.sources;
  assert.ok(row);
  base.sources = ["g1", "g2", "g3"].map((grant, index) => ({
    ...row, source: { ...row.source, connection_id: `mail-${index}` }, grant_ids: [grant], active_grant_ids: [grant],
  }));
  const [app, ...rest] = groupGrantAccessByApp([base]);
  assert.equal(rest.length, 0);
  assert.equal(app?.verified, true);
  assert.equal(app?.verifiedHost, "claude.ai");
  assert.deepEqual(app?.clientIds, [id]);
  assert.deepEqual(app?.grantIds, ["g1", "g2", "g3"]);
  assert.equal(app?.hrefId, "g1");
});

test("a dynamic registration named ChatGPT never joins the verified chatgpt.com app and keeps the warning state", () => {
  const verified = registration("https://chatgpt.com/metadata/a");
  const imposter = registration("cli_impostor", { domain_control_verified: false });
  const claimsVerified = registration("cli_claims", { domain_control_verified: true });
  for (const order of [[verified, imposter, claimsVerified], [imposter, claimsVerified, verified]]) {
    const apps = groupGrantAccessByApp(order);
    const real = apps.filter((app) => app.verified);
    assert.equal(real.length, 1);
    assert.deepEqual(real[0]?.clientIds, ["https://chatgpt.com/metadata/a"]);
    const others = apps.filter((app) => !app.verified);
    assert.deepEqual(others.flatMap((app) => app.clientIds).sort(), ["cli_claims", "cli_impostor"]);
    assert.ok(others.every((app) => app.verifiedHost === null && app.state === "reading"));
  }
});

test("a verified address is its own host: a return host that names another site never borrows its group", () => {
  const apps = groupGrantAccessByApp([
    registration("https://chatgpt.com/metadata/a"),
    registration("https://lookalike.example/metadata/a", { return_host: "chatgpt.com" }),
  ]);
  assert.deepEqual(apps.map((app) => app.verifiedHost).sort(), ["chatgpt.com", "lookalike.example"]);
  assert.equal(apps.find((app) => app.verifiedHost === "lookalike.example")?.place, "lookalike.example");
});

test("the verified origin is scheme, host and port of the https client id, and only when the server verified it", () => {
  const verify = (client_id: string, domain_control_verified = true) => verifiedAppOrigin({ client_id, domain_control_verified });
  assert.equal(verify("https://ChatGPT.com/metadata/a"), "https://chatgpt.com");
  assert.equal(verify("https://chatgpt.com:443/metadata/a"), "https://chatgpt.com");
  assert.equal(verify("https://chatgpt.com:8443/metadata/a"), "https://chatgpt.com:8443");
  assert.equal(verify("http://chatgpt.com/metadata/a"), null);
  assert.equal(verify("https://chatgpt.com/metadata/a", false), null);
  assert.equal(verify("https://user:pass@chatgpt.com/metadata/a"), null);
  assert.equal(verify("cli_dynamic"), null);
  const apps = groupGrantAccessByApp([registration("https://chatgpt.com/a"), registration("https://chatgpt.com:8443/b")]);
  assert.deepEqual(apps.map((app) => app.verifiedHost).sort(), ["chatgpt.com", "chatgpt.com:8443"]);
});

test("a verified document never joins an unverified registration that gives the same name", () => {
  const regs = [
    claudeDocument("mcp-oauth-client-metadata", "Claude"),
    registration("cli_one", { client_name: "Claude", return_host: "claude.ai", domain_control_verified: false }),
    registration("https://claude.ai/metadata/b", { client_name: "Claude", return_host: "claude.ai", domain_control_verified: false }),
  ];
  const apps = groupGrantAccessByApp(regs);
  const verified = apps.filter((app) => app.verified);
  assert.equal(verified.length, 1);
  assert.deepEqual(verified[0]?.clientIds, ["https://claude.ai/oauth/mcp-oauth-client-metadata"]);
  // The two the server did not verify are one app of their own, apart from the verified one.
  const unverified = apps.filter((app) => !app.verified);
  assert.equal(unverified.length, 1);
  assert.deepEqual(unverified[0]?.clientIds.sort(), ["cli_one", "https://claude.ai/metadata/b"]);
  // It returns to the verified app's own address, so it is not doubted.
  assert.equal(unverified[0]?.sharesName, false);
  assert.equal(unverified[0]?.returnsToVerifiedOrigin, true);
  assert.equal(verified[0]?.sharesName, false);
});

test("Home and Apps count apps, not approvals: the same grouping yields the same count", () => {
  const regs = [
    ...["a", "b", "c"].map((id) => registration(`https://chatgpt.com/metadata/${id}`)),
    ...["x", "y"].map((id) => registration(`https://claude.ai/metadata/${id}`, { client_name: "Claude", return_host: "claude.ai" })),
    ...Array.from({ length: 4 }, (_, index) => registration(`cli_${index}`, { client_name: `Notes ${index}`, return_host: null, domain_control_verified: false })),
  ];
  const reading = groupGrantAccessByApp(regs).filter((app) => app.state === "reading");
  assert.equal(reading.length, 9);
  assert.equal(reading.filter((app) => app.verified).length, 5);
  assert.equal(reading.flatMap((app) => app.clientIds).length, regs.length);
});

test("an app lists its approvals by the day each data source was first allowed, newest first", () => {
  const base = registration("https://chatgpt.com/metadata/a").sources[0]!;
  const row = (connection: string, issued: string) => ({ ...base, source: { ...base.source, connection_id: connection }, first_issued_at: issued });
  const [app] = groupGrantAccessByApp([
    registration("https://chatgpt.com/metadata/a", { sources: [row("a", "2026-12-04T10:00:00Z"), row("b", "2026-12-04T10:05:00Z"), row("c", "2026-11-20T09:00:00Z")] }),
  ]);
  assert.deepEqual(appApprovals(app!, 0), [
    { id: "2026-12-04", at: "2026-12-04T10:00:00Z", sourceCount: 2 },
    { id: "2026-11-20", at: "2026-11-20T09:00:00Z", sourceCount: 1 },
  ]);
  assert.deepEqual(appApprovals({ ...app!, state: "stopped" }, 0), []);
});

test("registrations nobody confirmed that give one name and one return host are one row with a count; another host is its own row", () => {
  const fourteen = Array.from({ length: 14 }, (_, index) => ofOneApp(`cli_${index}`, { client_name: "Claude", return_host: "claude.ai" }));
  const other = ofOneApp("cli_other", { client_name: "Claude", return_host: "lookalike.example" });
  const rows = groupGrantAccessByApp([...fourteen, other]);
  assert.equal(rows.length, 2);
  const joined = rows.find((row) => row.clientIds.length === 14);
  assert.ok(joined);
  assert.equal(appActiveConnections(joined).length, 14);
  assert.equal(joined.name, "Claude");
  assert.equal(joined.verified, false);
  assert.equal(joined.sharesName, false);
  assert.deepEqual(joined.grantIds.sort(), fourteen.map((r) => r.client_id).sort());
  // The one that returns elsewhere is never merged and says another app gives itself the name.
  const alone = rows.find((row) => row.clientIds[0] === "cli_other");
  assert.deepEqual(alone?.clientIds, ["cli_other"]);
  // With no verified app of that name, a same-name registration elsewhere is not a reason to warn.
  assert.equal(alone?.sharesName, false);
  assert.deepEqual(alone?.sourceAccess[0]?.active_grant_ids, ["cli_other"]);
});

test("the name warning needs a verified app of that name and a return host that is not its address", () => {
  const verified = claudeDocument("mcp-oauth-client-metadata", "Claude");
  const elsewhere = ofOneApp("cli_elsewhere", { client_name: "Claude", return_host: "claude.example.net" });
  const sameHost = ofOneApp("cli_same", { client_name: "Claude", return_host: "claude.ai" });
  const find = (apps: AppAccess[], id: string) => apps.find((app) => app.clientIds.includes(id));
  // Different host from the verified app of that name: the warning.
  assert.equal(find(groupGrantAccessByApp([verified, elsewhere]), "cli_elsewhere")?.sharesName, true);
  // The same host as the verified app: no warning, and the row is known to return to a verified address.
  const same = find(groupGrantAccessByApp([verified, sameHost]), "cli_same");
  assert.equal(same?.sharesName, false);
  assert.equal(same?.returnsToVerifiedOrigin, true);
  // No verified app of that name: no warning.
  assert.equal(find(groupGrantAccessByApp([elsewhere, sameHost]), "cli_elsewhere")?.sharesName, false);
  assert.equal(find(groupGrantAccessByApp([elsewhere]), "cli_elsewhere")?.sharesName, false);
  // A verified app is never warned about.
  assert.equal(find(groupGrantAccessByApp([verified, elsewhere]), verified.client_id)?.sharesName, false);
});

test("an app nobody confirmed with a name no other row gives does not warn", () => {
  const [row, ...rest] = groupGrantAccessByApp([ofOneApp("a"), ofOneApp("b")]);
  assert.equal(rest.length, 0);
  assert.equal(row?.sharesName, false);
});

test("a registration seen twice under one client id is still one unverified app", () => {
  const rows = groupGrantAccessByApp([
    registration("one"),
    registration("one", { domain_control_verified: false }),
    registration("https://chatgpt.com/a/client.json"),
    registration("https://chatgpt.com/b/client.json"),
  ]);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.filter((row) => row.verified).map((row) => row.clientIds), [["https://chatgpt.com/a/client.json"], ["https://chatgpt.com/b/client.json"]]);
  assert.deepEqual(rows.find((row) => !row.verified)?.clientIds, ["one", "one"]);
});
test("loopback, a missing address and a missing name never merge different client ids", () => {
  const rows = groupGrantAccessByApp([
    registration("a", { returns_to_this_computer: true, return_host: "localhost" }),
    registration("b", { returns_to_this_computer: true, return_host: "127.0.0.1" }),
    registration("c", { return_host: null }),
    registration("d", { return_host: null }),
    registration("e", { client_name: "", return_host: null }),
    registration("f", { client_name: "", return_host: null }),
    registration("g", { client_name: "" }),
  ]);
  assert.equal(rows.length, 7);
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
test("kinds union across merged registrations without mutating input; a registration with no verified address stays unverified", () => {
  const a = registration();
  const b = registration("one", { domain_control_verified: false });
  b.sources[0]!.kinds = ["threads"];
  const before = structuredClone([a, b]);
  const app = groupGrantAccessByApp([a, b])[0]!;
  assert.equal(app.verified, false);
  assert.equal(app.verifiedHost, null);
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
test("a waiting request keeps where its name came from: this request's own details first, never a stand-in", () => {
  const request = (client?: import("../lib/ref-client.ts").PendingApprovalClient | null) => ({
    object: "approval" as const, approval_id: "request", batch: false, kind: "consent" as const,
    created_at: "2026-11-25T00:00:00Z", client_id: "one", ...(client === undefined ? {} : { client }),
  });
  const waitingOf = (registrations: Registration[], client?: import("../lib/ref-client.ts").PendingApprovalClient | null) =>
    groupGrantAccessByApp(registrations, Date.now(), [request(client)]).find((row) => row.state === "waiting")!;
  const stand = ofOneApp("one", { client_name: "notes.example", client_name_source: "client_id", return_host: "notes.example" });
  const given = ofOneApp("one", { client_name: "Notes", client_name_source: "registration", return_host: "notes.example" });
  // The request's own details could not be read: a name made from an address is not carried over, and nothing is checked.
  const unreadableStandIn = waitingOf([stand], null);
  assert.equal(unreadableStandIn.name, UNKNOWN_APP_NAME);
  assert.equal(unreadableStandIn.nameGiven, false);
  assert.equal(unreadableStandIn.identityChecked, false);
  // A name an app really gave earlier is the last known name, and still not a check of this request.
  const unreadableGiven = waitingOf([given], null);
  assert.equal(unreadableGiven.name, "Notes");
  assert.equal(unreadableGiven.nameGiven, true);
  assert.equal(unreadableGiven.identityChecked, false);
  // This request's own details win over an earlier name, and they count as checked.
  const own = waitingOf([given], { display_name: null, registered_at: null, return_host: "other.example", verified_domain: null });
  assert.equal(own.name, UNKNOWN_APP_NAME);
  assert.equal(own.nameGiven, false);
  assert.equal(own.identityChecked, true);
  assert.equal(own.place, "other.example");
});
test("only a name the app registered or stored counts as a name it gave; a name made from its address does not", () => {
  const given = (row: Registration) => groupGrantAccessByApp([row])[0]!.nameGiven;
  assert.equal(given(registration("cli_registered", { client_name: "Notes", client_name_source: "registration", domain_control_verified: false })), true);
  assert.equal(given(registration("cli_stored", { client_name: "Todo", client_name_source: "stored", domain_control_verified: false })), true);
  assert.equal(given(registration("cli_address", { client_name: "notes.example", client_name_source: "client_id", return_host: "notes.example", domain_control_verified: false })), false);
  assert.equal(given(registration("cli_none", { client_name: "", client_name_source: null, return_host: null, domain_control_verified: false })), false);
});
test("an app registered with several callbacks names no place: only one registered host is a place", () => {
  const [app] = groupGrantAccessByApp([ofOneApp("cli_many", { return_host: "first.example", return_host_from: "other_redirect" })]);
  assert.equal(app?.place, "no address given");
  assert.equal(app?.returnsToRegisteredWebAddress, false);
});
test("connection names and the all-sources phrase come only from a complete inventory", () => {
  const names = new Map([["mail", "Gmail (work)"]]);
  const [app] = groupGrantAccessByApp([registration()], Date.now(), [], names);
  assert.deepEqual(app?.sources, ["Gmail (work)"]);
  assert.equal(app?.readsAllSources, true);
  names.set("personal-mail", "Gmail (personal)");
  assert.equal(groupGrantAccessByApp([registration()], Date.now(), [], names)[0]?.readsAllSources, false);
});

test("an archived entry is not one of the data sources an app must read to read them all", () => {
  const names = new Map([["mail", "Gmail (work)"], ["removed-mail", "Gmail"]]);
  const archivedSources = new Set(["removed-mail"]);
  const [app] = groupGrantAccessByApp([registration()], Date.now(), [], names, { archivedSources });
  assert.equal(app?.readsAllSources, true);
  // Only archived entries: there is no connected data source to read them all of.
  const [none] = groupGrantAccessByApp([registration()], Date.now(), [], new Map([["mail", "Gmail"]]), { archivedSources: new Set(["mail"]) });
  assert.equal(none?.readsAllSources, false);
});

test("an app that reads an archived entry lists it, marked as saved from a removed data source", () => {
  const names = new Map([["mail", "Gmail"]]);
  const [reading] = groupGrantAccessByApp([registration()], Date.now(), [], names, { archivedSources: new Set(["mail"]) });
  assert.deepEqual(reading?.sourceAccess.map((row) => [row.source.connection_id, row.archived]), [["mail", true]]);
  const [live] = groupGrantAccessByApp([registration()], Date.now(), [], names);
  assert.deepEqual(live?.sourceAccess.map((row) => [row.source.connection_id, row.archived]), [["mail", false]]);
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
  const active = ofOneApp("active");
  active.sources[0]!.kinds = ["owned_games"];
  const expired = ofOneApp("old");
  expired.sources[0]!.kinds = ["steam_profile"];
  expired.sources[0]!.expires_at = "2026-01-02T00:00:00Z";
  const now = Date.parse("2026-02-01");
  assert.deepEqual(groupGrantAccessByApp([active, expired], now)[0]?.sourceAccess[0]?.kinds, ["owned_games"]);
  assert.deepEqual(groupGrantAccessByApp([expired, active], now)[0]?.sourceAccess[0]?.kinds, ["owned_games"]);
  const second = ofOneApp("second");
  second.sources[0]!.kinds = ["steam_profile"];
  assert.deepEqual(groupGrantAccessByApp([active, second], now)[0]?.sourceAccess[0]?.kinds, ["owned_games", "steam_profile"]);
});

test("an app lists equivalent grant sources once across registrations", () => {
  const bare = ofOneApp("bare");
  const registry = ofOneApp("registry");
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

test("the legacy owner key is in no list of apps, so Activity never names it", () => {
  const label = "PDPP Polyfill Owner Bootstrap";
  const owner = registration("pdpp-polyfill-owner-bootstrap", { client_name: label, return_host: null });
  const app = registration("unrelated-app", { client_name: label, return_host: null });
  const apps = groupGrantAccessByApp([owner, app]);
  assert.deepEqual(apps.map(({ clientIds }) => clientIds), [["unrelated-app"]]);
  const read = (client_id: string) => ({ client_id, day: "2026-01-01", reads: 1, across_sources: 1, sources: [], last_at: null, permission_refusals: 0 });
  // A read by the owner key has no app to be listed under.
  assert.deepEqual(groupAppHistory([read(owner.client_id), read(app.client_id)], apps).map((row) => row.client_id), ["unrelated-app"]);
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

// Risk: merging two records of one app kept only the first record's connection ids and all-accounts flag, so
// the app showed access to fewer accounts than it holds. Oracle: the merged source row, in either order.
test("merging two records of one app keeps the union of their connection ids and all-accounts if either was", () => {
  const wide = (id: string, ids: string[], all = true) => {
    const reg = ofOneApp(id);
    const [row] = reg.sources;
    assert.ok(row);
    reg.sources = [{ ...row, source: { ...row.source, connection_id: null }, all_accounts: all, connection_ids: ids }];
    return reg;
  };
  for (const order of [[wide("a", ["x", "y"]), wide("b", ["y", "z"])], [wide("b", ["y", "z"]), wide("a", ["x", "y"])]]) {
    const [app] = groupGrantAccessByApp(order);
    assert.equal(app?.sourceAccess.length, 1);
    assert.deepEqual([...(app?.sourceAccess[0]?.connection_ids ?? [])].sort(), ["x", "y", "z"]);
    assert.equal(app?.sourceAccess[0]?.all_accounts, true);
  }
  for (const order of [[wide("a", [], false), wide("b", ["z"])], [wide("b", ["z"]), wide("a", [], false)]]) {
    const [app] = groupGrantAccessByApp(order);
    assert.equal(app?.sourceAccess.length, 1);
    assert.equal(app?.sourceAccess[0]?.all_accounts, true);
    assert.deepEqual(app?.sourceAccess[0]?.connection_ids, ["z"]);
  }
});

test("a stopped record's accounts never widen what an active record of the same app can read", () => {
  const active = ofOneApp("active");
  const stopped = ofOneApp("old");
  const [row] = active.sources;
  assert.ok(row);
  const service = { ...row, source: { ...row.source, connection_id: null } };
  active.sources = [{ ...service, all_accounts: false }];
  stopped.sources = [{ ...service, in_force: false, active_grant_ids: [], all_accounts: true, connection_ids: ["x", "y"] }];
  for (const order of [[active, stopped], [stopped, active]]) {
    const [app] = groupGrantAccessByApp(order);
    assert.equal(app?.sourceAccess[0]?.all_accounts, false);
    assert.deepEqual(app?.sourceAccess[0]?.connection_ids ?? [], []);
  }
});

test("one host spelled two ways is one host: a trailing dot, capitals and the https port make no difference", () => {
  assert.equal(canonicalHost("claude.ai."), "claude.ai");
  assert.equal(canonicalHost("Claude.AI"), "claude.ai");
  assert.equal(canonicalHost("claude.ai:443"), "claude.ai");
  assert.equal(canonicalHost("claude.ai.:443"), "claude.ai");
  // A port that is not the https default is a different host; a longer name is another host.
  assert.equal(canonicalHost("claude.ai:8443"), "claude.ai:8443");
  assert.notEqual(canonicalHost("claude.ai.example"), canonicalHost("claude.ai"));
  assert.notEqual(canonicalHost("claude.ai:8443"), canonicalHost("claude.ai"));
  assert.equal(canonicalHost("localhost:3000"), "localhost:3000");
});

test("registrations that return to one host spelled two ways are one row", () => {
  const dotted = ofOneApp("cli_dotted", { client_name: "Claude", return_host: "claude.ai." });
  const plain = ofOneApp("cli_plain", { client_name: "Claude", return_host: "claude.ai" });
  const capitals = ofOneApp("cli_capitals", { client_name: "Claude", return_host: "Claude.AI:443" });
  const rows = groupGrantAccessByApp([dotted, plain, capitals]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.place, "claude.ai");
  assert.equal(rows[0]?.clientIds.length, 3);
});

test("a longer host or another port is its own row, never merged with the app that returns to claude.ai", () => {
  const plain = ofOneApp("cli_plain", { client_name: "Claude", return_host: "claude.ai" });
  const longer = ofOneApp("cli_longer", { client_name: "Claude", return_host: "claude.ai.example" });
  const port = ofOneApp("cli_port", { client_name: "Claude", return_host: "claude.ai:8443" });
  assert.equal(groupGrantAccessByApp([plain, longer, port]).length, 3);
});

test("the name warning reads a return host the same way as the verified address", () => {
  const verified = claudeDocument("mcp-oauth-client-metadata", "Claude");
  const find = (apps: AppAccess[], id: string) => apps.find((app) => app.clientIds.includes(id));
  // The verified address spelled with a dot and capitals is still the same address: no warning.
  const dotted = ofOneApp("cli_dotted", { client_name: "Claude", return_host: "Claude.AI." });
  const same = find(groupGrantAccessByApp([verified, dotted]), "cli_dotted");
  assert.equal(same?.sharesName, false);
  assert.equal(same?.returnsToVerifiedOrigin, true);
  // A longer name and another port are other hosts: the warning stands.
  const longer = ofOneApp("cli_longer", { client_name: "Claude", return_host: "claude.ai.example" });
  const port = ofOneApp("cli_port", { client_name: "Claude", return_host: "claude.ai:8443" });
  assert.equal(find(groupGrantAccessByApp([verified, longer]), "cli_longer")?.sharesName, true);
  assert.equal(find(groupGrantAccessByApp([verified, port]), "cli_port")?.sharesName, true);
});

const stoppedSource = (id: string): Registration["sources"] => [
  {
    source: { kind: "connector", id: "gmail", connector_id: "gmail", connection_id: "mail" },
    kinds: ["messages"],
    in_force: false,
    first_issued_at: "2026-01-01T00:00:00Z",
    expires_at: null,
    stopped_at: "2026-11-01T00:00:00Z",
    stopped_reason: "removed",
    last_read_at: null,
    grant_ids: [id],
    active_grant_ids: [],
    package_ids: [],
  },
];

test("only a verified app that is reading now vouches for an address; a stopped one does not", () => {
  const stoppedVerified = claudeDocument("mcp-oauth-client-metadata", "Claude", { sources: stoppedSource("verified-grant") });
  const returning = ofOneApp("cli_returning", { client_name: "Claude", return_host: "claude.ai" });
  const find = (apps: AppAccess[], id: string) => apps.find((app) => app.clientIds.includes(id));
  // The verified app was removed: an unverified one returning to its old address gets the unconfirmed prompt.
  assert.equal(find(groupGrantAccessByApp([stoppedVerified, returning]), "cli_returning")?.returnsToVerifiedOrigin, false);
  // While the verified app is reading, the same registration returning to its address is not doubted.
  const reading = claudeDocument("mcp-oauth-client-metadata", "Claude");
  assert.equal(find(groupGrantAccessByApp([reading, returning]), "cli_returning")?.returnsToVerifiedOrigin, true);
});

test("a name is the same name whatever its case, spacing or invisible characters", () => {
  const verified = claudeDocument("mcp-oauth-client-metadata", "Claude");
  const find = (apps: AppAccess[], id: string) => apps.find((app) => app.clientIds.includes(id));
  for (const given of ["claude", "CLAUDE", "Cla\u200Bude", "  Claude  ", "\u00A0Claude\u00A0", "Claude\u2060"]) {
    const lookalike = ofOneApp("cli_lookalike", { client_name: given, return_host: "claude.example.net" });
    const apps = groupGrantAccessByApp([verified, lookalike]);
    assert.equal(find(apps, "cli_lookalike")?.sharesName, true, JSON.stringify(given));
    // The name it gave is the name shown.
    assert.equal(find(apps, "cli_lookalike")?.name, given.trim() || given);
  }
  // Two rows with the same name, spelled differently, say where each returns.
  const first = ofOneApp("cli_a", { client_name: "Notes", return_host: "a.example" });
  const second = ofOneApp("cli_b", { client_name: "notes ", return_host: "b.example" });
  const apps = groupGrantAccessByApp([first, second]);
  assert.equal(find(apps, "cli_a")?.showPlace, true);
  assert.equal(find(apps, "cli_b")?.showPlace, true);
});

test("a lookalike is vouched for only by a verified app of its own name that is reading now, not by any verified app at that address", () => {
  // "Claude" was verified at claude.ai and has stopped; another verified app, "Claude Code", reads at the same address.
  const stoppedClaude = claudeDocument("mcp-oauth-client-metadata", "Claude", { sources: stoppedSource("claude-grant") });
  const readingOther = claudeDocument("claude-code-client-metadata", "Claude Code");
  const lookalike = ofOneApp("cli_lookalike", { client_name: "Claude", return_host: "claude.ai" });
  const app = groupGrantAccessByApp([stoppedClaude, readingOther, lookalike]).find((one) => one.clientIds.includes("cli_lookalike"));
  assert.ok(app);
  // It does not skip the unconfirmed prompt, and it is warned about for taking a verified app's name.
  assert.equal(app.returnsToVerifiedOrigin, false);
  assert.equal(app.sharesName, true);
  // Control: when the verified app of that name is reading, the same registration is vouched for.
  const readingClaude = claudeDocument("mcp-oauth-client-metadata", "Claude");
  const vouched = groupGrantAccessByApp([readingClaude, readingOther, lookalike]).find((one) => one.clientIds.includes("cli_lookalike"));
  assert.equal(vouched?.returnsToVerifiedOrigin, true);
  assert.equal(vouched?.sharesName, false);
});

test("removing one connection of an app drops the sources only that connection provided", () => {
  const mail = registration("cli_mail", { client_name: "Notes", return_host: "notes.example", domain_control_verified: false });
  const base = mail.sources[0]!;
  const drive = registration("cli_drive", {
    client_name: "Notes",
    return_host: "notes.example",
    domain_control_verified: false,
    sources: [{ ...base, source: { ...base.source, id: "drive", connector_id: "drive", connection_id: "files" }, grant_ids: ["cli_drive"], active_grant_ids: ["cli_drive"] }],
  });
  const [app] = groupGrantAccessByApp([mail, drive]);
  assert.ok(app);
  assert.equal(app.connections?.length, 2);
  assert.equal(deriveAppReadingView(app, []).currentRows.length, 2);
  // The drive connection is removed in this browser, before the page refreshes: only the mail source is still read.
  const afterDrive = deriveAppReadingView(app, ["connection:cli_drive"]);
  assert.deepEqual(afterDrive.currentRows.map((row) => row.source.connection_id), ["mail"]);
  assert.equal(afterDrive.reading, true);
  // Removing both leaves nothing it can read.
  const afterBoth = deriveAppReadingView(app, ["connection:cli_drive", "connection:cli_mail"]);
  assert.deepEqual(afterBoth.currentRows, []);
  assert.equal(afterBoth.reading, false);
  // A source two connections both provide stays while one of them remains.
  const twin = registration("cli_twin", { client_name: "Notes", return_host: "notes.example", domain_control_verified: false });
  const [shared] = groupGrantAccessByApp([mail, twin]);
  assert.deepEqual(deriveAppReadingView(shared!, ["connection:cli_twin"]).currentRows.map((row) => row.source.connection_id), ["mail"]);
});

test("removing one connection drops its source even when another account is shown under the same name", () => {
  const first = registration("cli_a", { client_name: "Notes", return_host: "notes.example", domain_control_verified: false });
  const base = first.sources[0]!;
  const reads = (id: string, account: string): Registration =>
    registration(id, {
      client_name: "Notes",
      return_host: "notes.example",
      domain_control_verified: false,
      sources: [{ ...base, source: { ...base.source, connection_id: account }, grant_ids: [id], active_grant_ids: [id] }],
    });
  // Two different Gmail accounts, each read by its own registration of the app; both are shown as "Gmail".
  const [app] = groupGrantAccessByApp([reads("cli_a", "account-a"), reads("cli_b", "account-b")]);
  assert.ok(app);
  assert.deepEqual(app.connections?.map((connection) => connection.sources), [["Gmail"], ["Gmail"]]);
  assert.deepEqual(
    deriveAppReadingView(app, []).currentRows.map((row) => row.source.connection_id).sort(),
    ["account-a", "account-b"]
  );
  const afterA = deriveAppReadingView(app, ["connection:cli_a"]);
  assert.deepEqual(afterA.currentRows.map((row) => row.source.connection_id), ["account-b"]);
  assert.equal(afterA.reading, true);
  const afterB = deriveAppReadingView(app, ["connection:cli_b"]);
  assert.deepEqual(afterB.currentRows.map((row) => row.source.connection_id), ["account-a"]);
});

test("a lookalike that returns to a private or loopback address keeps the prompt and the warning next to a verified app there", () => {
  // The verified app and the lookalike share a name and a return address, but any program on that network or machine
  // can be at that address, so it says nothing about who the lookalike is.
  const verifiedAt = (host: string, patch: Partial<Registration> = {}) =>
    registration(`https://${host}/client.json`, { client_name: "Notes", return_host: host, ...patch });
  for (const host of ["192.168.1.20", "10.0.0.7", "127.0.0.1", "intranet-box", "printer.local", "[::1]", "[fd12::1]"]) {
    const lookalike = ofOneApp("cli_lookalike", { client_name: "Notes", return_host: host });
    const app = groupGrantAccessByApp([verifiedAt(host), lookalike]).find((one) => one.clientIds.includes("cli_lookalike"));
    assert.ok(app, host);
    assert.equal(app.returnsToVerifiedOrigin, false, `${host}: no exemption`);
    assert.equal(app.sharesName, true, `${host}: it is warned about`);
  }
  // On this computer, as the server reports a loopback return.
  const local = ofOneApp("cli_local", { client_name: "Notes", return_host: "localhost", returns_to_this_computer: true });
  const withLocal = groupGrantAccessByApp([verifiedAt("localhost", { returns_to_this_computer: true }), local]).find((one) =>
    one.clientIds.includes("cli_local")
  );
  assert.equal(withLocal?.returnsToVerifiedOrigin, false);
  assert.equal(withLocal?.sharesName, true);
});

test("a localhost return is not warned about without a verified app of that name, and is warned about with one", () => {
  const local = () => ofOneApp("cli_local", { client_name: "Notes", return_host: "localhost", returns_to_this_computer: true });
  const findLocal = (apps: AppAccess[]) => apps.find((one) => one.clientIds.includes("cli_local"));
  // No verified Notes: the localhost return alone raises no warning, even next to an unverified app of that name.
  const elsewhere = ofOneApp("cli_elsewhere", { client_name: "Notes", return_host: "notes.example" });
  assert.equal(findLocal(groupGrantAccessByApp([local(), elsewhere]))?.sharesName, false);
  // A verified Notes at localhost: any program on this computer can be at that address, so the warning stays.
  const verifiedLocal = registration("https://localhost/client.json", {
    client_name: "Notes",
    return_host: "localhost",
    returns_to_this_computer: true,
  });
  const withVerified = findLocal(groupGrantAccessByApp([verifiedLocal, local()]));
  assert.equal(withVerified?.returnsToVerifiedOrigin, false);
  assert.equal(withVerified?.sharesName, true);
});

test("two separate registrations at one public host are each vouched for by the verified app of their name", () => {
  const verified = claudeDocument("mcp-oauth-client-metadata", "Claude");
  const first = ofOneApp("cli_first", { client_name: "Claude", return_host: "claude.ai" });
  const second = ofOneApp("cli_second", { client_name: "claude", return_host: "claude.ai" });
  const apps = groupGrantAccessByApp([verified, first, second]);
  for (const id of ["cli_first", "cli_second"]) {
    const app = apps.find((one) => one.clientIds.includes(id));
    assert.equal(app?.returnsToVerifiedOrigin, true, id);
    assert.equal(app?.sharesName, false, id);
  }
});

test("a client-id address or a custom-scheme redirect is where an app was named, not where it returns, so it never vouches", () => {
  const verified = claudeDocument("mcp-oauth-client-metadata", "Claude");
  const find = (apps: AppAccess[], id: string) => apps.find((one) => one.clientIds.includes(id));
  // An older registration with no redirect on file: its host is the client id's own, which anyone can write.
  const older = ofOneApp("https://claude.ai/impostor/client.json", {
    client_name: "Claude",
    return_host: "claude.ai",
    return_host_from: "client_id",
  });
  const native = ofOneApp("cli_native", { client_name: "Claude", return_host: "claude.ai", return_host_from: "other_redirect" });
  const apps = groupGrantAccessByApp([verified, older, native]);
  for (const id of [older.client_id, "cli_native"]) {
    assert.equal(find(apps, id)?.returnsToVerifiedOrigin, false, `${id}: no exemption`);
    assert.equal(find(apps, id)?.sharesName, true, `${id}: it is warned about`);
  }
  // Control: the same host from a registered web redirect is vouched for.
  const web = ofOneApp("cli_web", { client_name: "Claude", return_host: "claude.ai" });
  assert.equal(find(groupGrantAccessByApp([verified, web]), "cli_web")?.returnsToVerifiedOrigin, true);
  // A registration that did not come from a web redirect is never merged into the web one: it is its own row, still
  // warned about, and it neither lends nor takes the web row's standing.
  const mixed = groupGrantAccessByApp([verified, web, native]);
  assert.deepEqual(find(mixed, "cli_web")?.clientIds, ["cli_web"]);
  assert.equal(find(mixed, "cli_web")?.returnsToVerifiedOrigin, true);
  assert.deepEqual(find(mixed, "cli_native")?.clientIds, ["cli_native"]);
  assert.equal(find(mixed, "cli_native")?.sharesName, true);
});

// Risk: an app's last read was worded in UTC and en-US whatever zone and language the page was asked in.
test("an app's last read is worded in the viewer's own day and language", () => {
  const now = Date.parse("2026-12-08T20:00:00Z");
  const at = "2026-11-30T03:00:00Z";
  assert.equal(formatAppLastRead(at, now, { language: "en-US", zone: "America/Los_Angeles" }), "Nov\u00a029");
  assert.equal(formatAppLastRead(at, now, { language: "en-US", zone: 0 }), "Nov\u00a030");
  assert.equal(formatAppLastRead("2026-11-30T20:00:00Z", now, { language: "en-GB", zone: "Asia/Tokyo" }), "1\u00a0Dec");
  assert.equal(formatAppLastRead("2026-11-30T20:00:00Z", now, { language: "en-GB", zone: 0 }), "30\u00a0Nov");
  // A written clock keeps its own day whatever the viewer's zone; a day with no clock is that day.
  assert.equal(formatAppLastRead("2026-11-30T03:00:00", now, { language: "en-US", zone: "America/Los_Angeles" }), "Nov\u00a030, 3:00\u00a0AM");
  assert.equal(formatAppLastRead("2026-11-30", now, { language: "en-US", zone: "America/Los_Angeles" }), "Nov\u00a030");
  assert.equal(formatAppLastRead(null, now, { language: "en-US", zone: 0 }), "Has not read anything yet");
  assert.equal(formatAppLastRead("nonsense", now, { language: "en-US", zone: 0 }), "Time not available");
  // Zones that are not known are UTC, never the process's own.
  assert.equal(formatAppLastRead(at, now, { language: "en-US", zone: 99_999 }), "Nov\u00a030");
  assert.equal(formatAppLastRead(at, now, { language: "en-US", zone: 90.5 }), "Nov\u00a030");
});

test("two approvals of one day stay two, and an approval that ended gives no date to one in force", () => {
  const base = registration("https://chatgpt.com/metadata/a").sources[0]!;
  const row = (connection: string, approvals: { id: string; issued_at: string }[]) => ({
    ...base, source: { ...base.source, connection_id: connection }, first_issued_at: "2026-08-01T09:00:00Z", active_approvals: approvals,
  });
  const morning = { id: "pkg_1", issued_at: "2026-12-04T10:00:00Z" };
  const afternoon = { id: "pkg_2", issued_at: "2026-12-04T15:00:00Z" };
  const [app] = groupGrantAccessByApp([
    registration("https://chatgpt.com/metadata/a", { sources: [row("a", [morning]), row("b", [morning, afternoon])] }),
  ]);
  assert.deepEqual(appApprovals(app!, 0), [
    { id: "pkg_2", at: afternoon.issued_at, sourceCount: 1 },
    { id: "pkg_1", at: morning.issued_at, sourceCount: 2 },
  ]);
  assert.deepEqual(app!.connections?.map(({ approvals, since }) => ({ approvals, since })), [{ approvals: [morning, afternoon], since: morning.issued_at }]);
  assert.equal(app!.since, morning.issued_at);
});
