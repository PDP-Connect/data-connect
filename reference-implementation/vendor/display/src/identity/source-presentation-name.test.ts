// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { sourceNameBreakParts, sourcePresentationName, type SourcePresentationInput } from "./source-presentation-name.ts";
import { connectionAccountLabels } from "./approval-words.ts";
import { connectionPresentationName, connectionPresentationNames, type ConnectionNameRow } from "./connection-display-name.ts";

const mail: SourcePresentationInput = { id: "one", serviceId: "mail", service: "Example Mail", connectedAt: "2026-11-07T12:00:00Z" };
const format = (date: string) => date.startsWith("2026-11-07") ? "Nov 7" : "Nov 9";
const named = (id: string, account: string): SourcePresentationInput => ({ ...mail, id, account });

test("a service connected once is the service's name, whatever the account is called", () => {
  assert.deepEqual(sourcePresentationName({ ...mail, account: "casey.reader@example.test" }, [{ ...mail, account: "casey.reader@example.test" }], format),
    { line: "Example Mail" });
  assert.deepEqual(sourcePresentationName(mail, [], format), { line: "Example Mail" });
});

test("a caller that does not know how many connections exist keeps the account it chose", () => {
  assert.deepEqual(sourcePresentationName({ ...mail, account: "casey.reader@example.test" }, undefined, format),
    { line: "Example Mail · casey.reader@example.test" });
});

test("two connections of one service are each the full name", () => {
  const first = named("one", "casey.reader@example.test");
  const second = named("two", "Work");
  assert.equal(sourcePresentationName(first, [first, second], format).line, "Example Mail · casey.reader@example.test");
  assert.equal(sourcePresentationName(second, [first, second], format).line, "Example Mail · Work");
});

test("three connections of one service are each told apart; a connection of another service does not count", () => {
  const rows = [named("one", "Personal"), named("two", "Work"), { ...mail, id: "three", connectedAt: "2026-11-09T12:00:00Z" }];
  assert.deepEqual(rows.map(row => sourcePresentationName(row, rows, format).line),
    ["Example Mail · Personal", "Example Mail · Work", "Example Mail"]);
  const other = { id: "elsewhere", serviceId: "different", service: "Different Service" };
  assert.equal(sourcePresentationName(named("one", "Personal"), [named("one", "Personal"), other], format).line, "Example Mail");
});

test("two connections with no account are told apart by when each was added", () => {
  const second = { ...mail, id: "two", connectedAt: "2026-11-09T12:00:00Z" };
  assert.equal(sourcePresentationName(mail, [mail, second], format).line, "Example Mail · added Nov 7");
  assert.equal(sourcePresentationName(second, [mail, second], format).line, "Example Mail · added Nov 9");
  assert.equal(sourcePresentationName({ ...mail, connectedAt: "invalid" }, [{ ...mail, connectedAt: "invalid" }, second], format).line, "Example Mail");
});

const row = (connection_id: string, display_name: string, extra: Partial<ConnectionNameRow> = {}): ConnectionNameRow =>
  ({ connection_id, connector_id: "mail", connector_display_name: "Example Mail", display_name, ...extra });

test("the visible inventory does not print a connection identifier or duplicate a folded service prefix", () => {
  const names = connectionPresentationNames([
    row("cin_fixture_1", "cin_fixture_1"),
    row("cin_fixture_2", "Example Mail - casey.reader@example.test"),
  ], format);
  assert.equal(names.get("cin_fixture_1")?.line, "Example Mail");
  assert.equal(names.get("cin_fixture_2")?.line, "Example Mail · casey.reader@example.test");
});

test("a connection's account label takes precedence over its combined display name once the service has another connection", () => {
  const combined = row("cin_fixture_1", "Example Mail - reader@example.test - mailbox@example.test", { connection_account_label: "mailbox@example.test" });
  assert.equal(connectionPresentationNames([combined]).get("cin_fixture_1")?.line, "Example Mail");
  assert.equal(connectionPresentationNames([combined, row("cin_fixture_2", "Example Mail - Work")]).get("cin_fixture_1")?.line, "Example Mail · mailbox@example.test");
});

test("one page reading its own connection and the person's others names it as the whole inventory does", () => {
  const inventory = [row("a", "Example Mail - Personal"), row("b", "Example Mail - Work", { connection_account_label: "Work address" }), row("c", "Example Mail")];
  const whole = connectionPresentationNames(inventory, format);
  for (const entry of inventory) assert.deepEqual(connectionPresentationName(entry, inventory.filter(other => other !== entry), format), whole.get(entry.connection_id), entry.connection_id);
  assert.equal(connectionPresentationName(inventory[0]!, [], format).line, "Example Mail", "a service connected once is the service's name");
});

test("a page that could not read the person's other connections keeps the account it was told", () => {
  assert.equal(connectionPresentationName(row("a", "Example Mail - Personal")).line, "Example Mail · Personal");
  assert.equal(connectionPresentationName(row("a", "Example Mail")).line, "Example Mail");
});

const account = (id: string, extra: Record<string, string> = {}) =>
  ({ id, service: "mail", serviceName: "Example Mail", addedAt: "2026-11-09T12:00:00Z", ...extra });

test("a lone account with no name gets no date; a date only tells apart unnamed accounts of one service", () => {
  assert.equal(connectionAccountLabels([account("a")]).get("a"), "");
  assert.equal(connectionAccountLabels([account("a"), account("b", { displayName: "Work" })]).get("a"), "");
  assert.equal(connectionAccountLabels([account("a"), account("b", { service: "other" })]).get("a"), "");
  const two = connectionAccountLabels([account("a"), account("b", { addedAt: "2026-11-07T12:00:00Z" })]);
  assert.equal(two.get("a"), "added Nov 9");
  assert.equal(two.get("b"), "added Nov 7");
});

test("two unnamed connections told apart by date read as service · added date, a lone one as the service", () => {
  const rows = [
    row("a", "Example Mail", { connection_added_at: "2026-11-09T12:00:00Z" }),
    row("b", "Example Mail", { connection_added_at: "2026-11-07T12:00:00Z" }),
  ];
  assert.deepEqual([...connectionPresentationNames(rows, format).values()].map(name => name.line), ["Example Mail · added Nov 9", "Example Mail · added Nov 7"]);
  assert.equal(connectionPresentationNames(rows.slice(0, 1), format).get("a")?.line, "Example Mail");
});

test("two unnamed connections are told apart even when the caller gives no date writer", () => {
  const rows = [
    row("a", "Example Mail", { connection_added_at: "2026-11-09T12:00:00Z" }),
    row("b", "Example Mail", { connection_added_at: "2026-11-07T12:00:00Z" }),
  ];
  assert.deepEqual([...connectionPresentationNames(rows).values()].map(name => name.line), ["Example Mail · added Nov 9", "Example Mail · added Nov 7"]);
});

test("a connection with no usable name evidence is never shown by its identifier", () => {
  const noName = sourcePresentationName({ id: "cin_0123456789abcdef", serviceId: "", service: "" }, [], format);
  assert.equal(noName.line, "Data source");
  const names = connectionPresentationNames([row("cin_0123456789abcdef", "cin_0123456789abcdef", { connector_display_name: null, connector_id: "" })]);
  assert.ok(!names.get("cin_0123456789abcdef")?.line.includes("cin_"));
});

test("a name breaks after @, . and - first", () => {
  assert.deepEqual(sourceNameBreakParts("Mail · weekly-shopping@example.co.uk"), ["Mail · weekly-", "shopping@", "example.", "co.", "uk"]);
  assert.deepEqual(sourceNameBreakParts("Steam"), ["Steam"]);
  assert.deepEqual(sourceNameBreakParts(""), []);
  assert.deepEqual(sourceNameBreakParts("a@.-b"), ["a@", ".", "-", "b"]);
});

test("a hyphen inside a service's own name is not the split between service and account", () => {
  const saved = row("a", "Example Mail (Browser Sign-In) - Home", { connector_display_name: "Example Mail (Browser Sign-In)" });
  const other = row("b", "Example Mail (Browser Sign-In) - Work", { connector_display_name: "Example Mail (Browser Sign-In)" });
  assert.equal(connectionPresentationNames([saved, other]).get("a")?.line, "Example Mail · Home");
  assert.equal(connectionAccountLabels([{ id: "a", service: "mail", serviceName: "H-E-B", displayName: "H-E-B - practice" }]).get("a"), "practice");
});
