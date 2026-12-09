// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { sourcePresentationName } from "./source-presentation-name.ts";
import { connectionPresentationNames } from "./connection-display-name.ts";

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
