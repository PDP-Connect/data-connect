// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { serverInviteTarget } from "./people-invite-address.ts";

test("server invite is unavailable on this computer only or without a usable address", () => {
  for (const address of ["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173", "", "http://0.0.0.0"]) {
    assert.deepEqual(serverInviteTarget(address), { kind: "unavailable" });
  }
});

test("only a private-network address marks the invite for the same network", () => {
  assert.deepEqual(serverInviteTarget("http://192.168.1.31:5173"), { kind: "server", outside: false });
  assert.deepEqual(serverInviteTarget("https://data.example.test"), { kind: "server", outside: true });
});
