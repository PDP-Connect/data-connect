// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { buildSignedInModel, publicSessionAddress, signedInDevices } from "./signed-in-model.ts";
import { buildSettingsPractice } from "./settings-practice.ts";
test('thirteen identical labels retain distinct rows, current first and five initially', () => {
  const practice = buildSettingsPractice('sessions-thirteen'); assert.ok(practice);
  const input = practice.inventory.sessions;
  const model = buildSignedInModel(input);
  assert.equal(model.total, 13); assert.equal(model.rows.length, 5);
  assert.equal(model.rows[0]?.current, true);
  assert.equal(buildSignedInModel(input, true).rows.length, 13);
  assert.equal(new Set(model.rows.map(row => row.id)).size, 5);
});
test('only public IPv4 and IPv6 addresses are shown', () => {
  for (const address of [null, '127.0.0.1', '10.0.0.2', '192.168.0.1', '172.16.0.1', '169.254.1.2', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:192.168.1.1', 'not an address']) assert.equal(publicSessionAddress(address), null, String(address));
  for (const address of ['8.8.8.8', '2606:4700:4700::1111']) assert.equal(publicSessionAddress(address), address);
});
test('the count is every row behind it, and rows are hidden only before Show all', () => {
  const practice = buildSettingsPractice('sessions-thirteen'); assert.ok(practice);
  const all = practice.inventory.sessions;
  for (let count = 0; count <= all.length; count += 1) {
    for (const showAll of [false, true]) {
      const model = buildSignedInModel(all.slice(0, count), showAll);
      assert.equal(model.total, count);
      assert.equal(model.rows.length + model.hidden, count, `${count} rows, show all ${showAll}`);
      assert.equal(model.hidden > 0, !showAll && count > 5);
    }
  }
  assert.equal(signedInDevices(0), 'No signed-in devices');
  assert.equal(signedInDevices(1), '1 signed-in device');
  assert.equal(signedInDevices(3), '3 signed-in devices');
});
