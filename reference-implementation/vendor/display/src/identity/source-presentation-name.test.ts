// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { soleLiveConnectionIds, sourceNameBreakParts, sourcePresentationName } from "./source-presentation-name.ts";
import { archivedEntryName, connectionNameDisambiguators, connectionPresentationNames, sourceAccountLabels, sourceConnectionDisplayName } from "./connection-display-name.ts";
import { connectionAccountLabels } from "./approval-words.ts";

const mail = { id: "one", serviceId: "mail", service: "Example Mail", connectedAt: "2026-11-07T12:00:00Z" };
const format = () => "Nov 7";

test("the same source name provides a one-line label and a service/account heading", () => {
  assert.deepEqual(sourcePresentationName({ ...mail, account: "casey.reader@example.test" }, [], format), {
    line: "Example Mail · casey.reader@example.test", title: "Example Mail", under: "casey.reader@example.test",
  });
});

test("an unnamed source uses its added date beside any account of the same service", () => {
  assert.deepEqual(sourcePresentationName(mail, [
    mail,
    { ...mail, id: "named", account: "work" },
    { ...mail, id: "another-service", serviceId: "different" },
  ], format), { line: "Example Mail, added Nov 7", title: "Example Mail", under: "added Nov 7", listLabel: "added Nov 7" });
  assert.deepEqual(sourcePresentationName(mail, [{ ...mail, id: "second" }], format), {
    line: "Example Mail, added Nov 7", title: "Example Mail", under: "added Nov 7", listLabel: "added Nov 7",
  });
  assert.equal(sourcePresentationName({ ...mail, connectedAt: "invalid" }, [{ ...mail, id: "second" }], format).under, "Unnamed account");
});

test("the visible inventory does not print a connection identifier or duplicate a folded service prefix", () => {
  const names = connectionPresentationNames([
    { connection_id: "cin_fixture_1", connector_id: "mail", connector_display_name: "Example Mail", display_name: "cin_fixture_1" },
    { connection_id: "cin_fixture_2", connector_id: "mail", connector_display_name: "Example Mail", display_name: "Example Mail · casey.reader@example.test" },
  ], format);
  assert.equal(names.get("cin_fixture_1")?.line, "Example Mail, Unnamed account");
  assert.equal(names.get("cin_fixture_2")?.line, "Example Mail · casey.reader@example.test");
});

test("unnamed accounts added on the same day remain distinguishable", () => {
  const source = { connector_id: "mail", connector_display_name: "Example Mail", display_name: "Example Mail" };
  const names = connectionPresentationNames([
    { ...source, connection_id: "first", connection_added_at: "2026-11-07T12:00:00Z" },
    { ...source, connection_id: "second", connection_added_at: "2026-11-07T14:00:00Z" },
  ], format);
  assert.equal(names.get("first")?.line, "Example Mail · Account 1");
  assert.equal(names.get("second")?.line, "Example Mail · Account 2");
});

test("a connection's account label takes precedence over its combined display name", () => {
  const names = connectionPresentationNames([{
    connection_id: "cin_fixture_1",
    connector_id: "mail",
    connector_display_name: "Example Mail",
    connection_account_label: "mailbox@example.test",
    display_name: "Example Mail - reader@example.test - mailbox@example.test",
  }]);
  assert.equal(names.get("cin_fixture_1")?.line, "Example Mail · mailbox@example.test");
});

// An archived entry keeps records from a data source that was removed. Its date is not when anything was added, and it
// is no second account: it never reads "added <date>" or "Account N", and it never makes a live sibling read so.
const live = { connection_id: "cin_live", connector_id: "steam", connector_display_name: "Steam", display_name: "Steam", connection_added_at: "2026-01-01T00:00:00Z" };
const removed = { connection_id: "cin_removed", connector_id: "steam", connector_display_name: "Steam", display_name: "steam", connection_added_at: "2026-12-09T00:00:00Z", source_visibility: "archived" };
const removedWithAccount = { connection_id: "cin_gh", connector_id: "github", connector_display_name: "GitHub", display_name: "github", connection_account_identity: "scene-account", source_visibility: "archived" };

test("an archived entry is never named by a date or a number, and never numbers its live sibling", () => {
  const labels = connectionAccountLabels([
    { id: "live", service: "steam", displayName: "Steam", addedAt: "2026-01-01T00:00:00Z" },
    { id: "removed", service: "steam", displayName: "steam", addedAt: "2026-12-09T00:00:00Z", archived: true },
    { id: "live-2", service: "mail", displayName: "Personal" },
    { id: "removed-2", service: "mail", displayName: "Personal", archived: true },
  ]);
  // An archive is no second connection, so the one live connection needs no date to tell it apart.
  assert.deepEqual(Object.fromEntries(labels), { live: "", removed: "", "live-2": "Personal", "removed-2": "Personal" });
  assert.equal(sourceAccountLabels([live, removed]).get("cin_removed"), "");
});

test("an archived entry standing alone reads \"<name> (removed)\"; its live sibling gets no date because of it", () => {
  const names = connectionPresentationNames([live, removed, removedWithAccount], format);
  assert.equal(names.get("cin_live")?.line, "Steam");
  assert.equal(names.get("cin_removed")?.line, "Steam (removed)");
  assert.equal(names.get("cin_gh")?.line, "GitHub · scene-account (removed)");
  assert.equal(sourceConnectionDisplayName(removed, ""), "Steam (removed)");
  assert.equal(sourceConnectionDisplayName(removedWithAccount, "scene-account"), "GitHub · scene-account (removed)");
  assert.equal(sourceConnectionDisplayName({ ...removed, connector_display_name: "Removed data source" }, ""), "Removed data source");
  assert.deepEqual(connectionNameDisambiguators([{ ...live, display_name: "steam" }, removed]), new Map());
});

test("inside the Archived group an entry is its service, then its account after \"·\"", () => {
  assert.equal(archivedEntryName("Steam", ""), "Steam");
  assert.equal(archivedEntryName("GitHub", "scene-account"), "GitHub · scene-account");
});

test("a saved hyphen join reads with a middle dot, in the shorter form unless both parts tell two apart", () => {
  const github = { connector_id: "github", connector_display_name: "GitHub" };
  // One account: the shorter form, never the three-part hyphen join.
  assert.equal(
    sourceConnectionDisplayName({ ...github, connection_id: "a", display_name: "GitHub - Cedar Studio - scene-account" }, "Cedar Studio - scene-account"),
    "GitHub · scene-account",
  );
  assert.equal(
    sourceConnectionDisplayName({ connector_id: "amazon", connector_display_name: "Amazon", connection_id: "b", display_name: "Amazon - family@example.com" }, "family@example.com"),
    "Amazon · family@example.com",
  );
  // Both parts are needed only when each part alone also names another account.
  const rows = [
    { ...github, connection_id: "a", display_name: "GitHub - Cedar Studio - scene-account" },
    { ...github, connection_id: "b", display_name: "GitHub - Cedar Studio - other-account" },
    { ...github, connection_id: "c", display_name: "GitHub - Other Studio - scene-account" },
  ];
  const names = connectionPresentationNames(rows);
  assert.equal(names.get("a")?.line, "GitHub · Cedar Studio · scene-account");
  assert.equal(names.get("b")?.line, "GitHub · other-account");
  assert.equal(names.get("c")?.line, "GitHub · Other Studio");
  // A list with room keeps the account on its own second line, shortened the same way.
  const labels = sourceAccountLabels(rows);
  assert.equal(labels.get("a"), "Cedar Studio · scene-account");
  assert.equal(labels.get("b"), "other-account");
});

test("only a complete inventory with one proven live account gives a bare service name", () => {
  const one = { connection_id: "a", connector_id: "parcel", state: "live" } as const;
  const archived = { connection_id: "old", connector_id: "parcel", state: "not_live" } as const;
  const unknown = { connection_id: "maybe", connector_id: "parcel", state: "unknown" } as const;
  const two = { ...one, connection_id: "b" };
  assert.deepEqual([...soleLiveConnectionIds([one], false, row => row.state)], []);
  assert.deepEqual([...soleLiveConnectionIds([one, one, archived], true, row => row.state)], ["a"]);
  assert.deepEqual([...soleLiveConnectionIds([one, unknown], true, row => row.state)], []);
  assert.deepEqual([...soleLiveConnectionIds([one, two], true, row => row.state)], []);
  assert.deepEqual([...soleLiveConnectionIds([unknown, archived], true, row => row.state)], []);
});

test("break opportunities preserve the entire saved name", () => {
  const name = "Office-Team.Account@example.test";
  assert.deepEqual(sourceNameBreakParts(name), ["Office-", "Team.", "Account@", "example.", "test"]);
  assert.equal(sourceNameBreakParts(name).join(""), name);
});
