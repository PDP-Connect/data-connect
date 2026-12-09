// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { sourceNameBreakParts, sourcePresentationName } from "./source-presentation-name.ts";
import { archivedEntryName, connectionNameDisambiguators, connectionPresentationName, connectionPresentationNames, sourceAccountLabels, sourceConnectionDisplayName } from "./connection-display-name.ts";
import { connectionAccountLabels } from "./approval-words.ts";

const mail = { id: "one", serviceId: "mail", service: "Example Mail", connectedAt: "2026-11-07T12:00:00Z" };
const format = () => "Nov 7";

test("the same source name provides a one-line label and a service/account heading", () => {
  assert.deepEqual(sourcePresentationName({ ...mail, account: "casey.reader@example.test" }, [], format), {
    line: "Example Mail · casey.reader@example.test", title: "Example Mail", under: "casey.reader@example.test",
  });
});

test("an unnamed source is just the service unless another visible source of that service is unnamed", () => {
  assert.deepEqual(sourcePresentationName(mail, [
    mail,
    { ...mail, id: "named", account: "work" },
    { ...mail, id: "another-service", serviceId: "different" },
  ], format), { line: "Example Mail", title: "Example Mail", under: null });
  assert.deepEqual(sourcePresentationName(mail, [{ ...mail, id: "second" }], format), {
    line: "Example Mail · added Nov 7", title: "Example Mail", under: "added Nov 7",
  });
  assert.equal(sourcePresentationName({ ...mail, connectedAt: "invalid" }, [{ ...mail, id: "second" }], format).under, null);
});

test("the visible inventory does not print a connection identifier or duplicate a folded service prefix", () => {
  const names = connectionPresentationNames([
    { connection_id: "cin_fixture_1", connector_id: "mail", connector_display_name: "Example Mail", display_name: "cin_fixture_1" },
    { connection_id: "cin_fixture_2", connector_id: "mail", connector_display_name: "Example Mail", display_name: "Example Mail · casey.reader@example.test" },
  ], format);
  assert.equal(names.get("cin_fixture_1")?.line, "Example Mail");
  assert.equal(names.get("cin_fixture_2")?.line, "Example Mail · casey.reader@example.test");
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

test("one account shortens only with a complete service inventory", () => {
  const row = { connection_id: "normal", connector_id: "mail", connector_display_name: "Example Mail", display_name: "Example Mail - Work" };
  const otherService = { ...row, connection_id: "other", connector_id: "photos", connector_display_name: "Photos", display_name: "Photos - Work" };
  assert.equal(connectionPresentationNames([row, otherService], undefined, true).get("normal")?.line, "Example Mail");
  assert.equal(connectionPresentationNames([row, row], undefined, true).get("normal")?.line, "Example Mail");
  assert.equal(connectionPresentationNames([row], undefined, false).get("normal")?.line, "Example Mail · Work");
  assert.equal(connectionPresentationName(row).line, "Example Mail · Work");
});

test("named accounts are distinguished and unnamed accounts use their added day", () => {
  const first = { connection_id: "one", connector_id: "mail", connector_display_name: "Example Mail", display_name: "Example Mail", connection_added_at: "2026-11-07T12:00:00Z" };
  const second = { ...first, connection_id: "two", connection_added_at: "2026-11-09T12:00:00Z" };
  const names = connectionPresentationNames([first, second]);
  assert.equal(names.get("one")?.line, "Example Mail · added Nov 7");
  assert.equal(names.get("two")?.line, "Example Mail · added Nov 9");
  const label = connectionPresentationName({ ...first, connector_display_name: "Archive-Mail", display_name: "Archive-Mail - Work" });
  assert.equal(label.line, "Archive-Mail · Work");
});

test("punctuation gives long source names soft breaks without changing their text", () => {
  const name = "Example Mail · reader-long@example.test";
  const parts = sourceNameBreakParts(name);
  assert.deepEqual(parts, ["Example Mail · reader-", "long@", "example.", "test"]);
  assert.equal(parts.join(""), name);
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
  assert.deepEqual(Object.fromEntries(labels), { live: "added Jan 1", removed: "", "live-2": "Personal", "removed-2": "Personal" });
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

test("two alike archived entries remain separate and do not prevent a proven live single name", () => {
  const live = { connection_id: "live", connector_id: "mail", connector_display_name: "Example Mail", display_name: "Example Mail - Work" };
  const removed = { ...live, source_visibility: "archived" };
  const first = { ...removed, connection_id: "removed-one", archive: { record_count: 1, saved_from: null, saved_until: null, name_detail: "saved until Nov 7" } };
  const second = { ...removed, connection_id: "removed-two", archive: { record_count: 1, saved_from: null, saved_until: null, name_detail: "saved until Nov 9" } };
  const names = connectionPresentationNames([live, first, second], format, true);
  assert.equal(names.size, 3);
  assert.equal(names.get(live.connection_id)?.line, "Example Mail");
  assert.equal(names.get(first.connection_id)?.line, "Example Mail · Work (removed) · saved until Nov 7");
  assert.equal(names.get(second.connection_id)?.line, "Example Mail · Work (removed) · saved until Nov 9");
  assert.equal(connectionPresentationName(first).line, names.get(first.connection_id)?.line);
});
