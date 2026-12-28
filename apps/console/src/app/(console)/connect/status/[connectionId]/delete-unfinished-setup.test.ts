// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as React from "react";
import type { ConnectionSetupStatus } from "../../../lib/ref-client.ts";

Object.assign(globalThis, { React });
const DangerZone = () => null;
mock.module(new URL("../../../sources/[connector]/connection-danger-zone.tsx", import.meta.url).href, { namedExports: { ConnectionDangerZone: DangerZone } });
const component = import("./delete-unfinished-setup.tsx");

const setup = (change: Partial<ConnectionSetupStatus> = {}) => ({
  connection_id: "cin_setup",
  credential: { credential_kind: null, present: false },
  run: { run_id: "run-setup", status: "cancelled" },
  running: false,
  status: "draft",
  ...change,
}) as unknown as ConnectionSetupStatus;

async function zone(status: ConnectionSetupStatus, holdsRecords = false) {
  const { DeleteUnfinishedSetup } = await component;
  return DeleteUnfinishedSetup({ holdsRecords, name: "Invented source", serviceName: "Invented", status }) as React.ReactElement<Record<string, unknown>> | null;
}

test("a setup the person stopped can be deleted from its status page", async () => {
  const drawn = await zone(setup());
  assert.equal(drawn?.type, DangerZone);
  assert.deepEqual(
    [drawn?.props.section, drawn?.props.connectionId, drawn?.props.neverConnected, drawn?.props.activeRunId],
    ["remove", "cin_setup", true, null]
  );
  const page = await readFile(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
  assert.match(page, /<DeleteUnfinishedSetup /);
});

test("a setup whose sync is waiting is stopped by its delete", async () => {
  assert.equal((await zone(setup({ running: true })))?.props.activeRunId, "run-setup");
});

test("records that arrived are not erased without the name being typed, and a finished source has no second delete", async () => {
  assert.equal((await zone(setup(), true))?.props.neverConnected, false);
  assert.equal(await zone(setup({ status: "active" })), null);
});
