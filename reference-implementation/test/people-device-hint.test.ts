// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { scopeFor } from "./helpers/scope-for.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { approveOwnerDeviceAuthorization } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { SIGN_IN_NAMES, startPeopleWorld } from "./helpers/people/world.ts";

test("an unsigned login hint cannot choose who approves a device", async () => {
  const world = await startPeopleWorld();
  try {
    const response = await fetch(`${world.asUrl}/oauth/device_authorization`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "pdpp_cli", login_hint: SIGN_IN_NAMES.B }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { user_code: string };
    const subject = async () => {
      if (isPostgresStorageBackend()) {
        const { rows } = await postgresQuery<{ subject_id: string | null }>(
          "SELECT subject_id FROM owner_device_auth WHERE user_code = $1",
          [body.user_code]
        );
        return rows[0]?.subject_id;
      }
      return getDb()
        .prepare("SELECT subject_id FROM owner_device_auth WHERE user_code = ?")
        .get<{ subject_id: string | null }>(body.user_code)?.subject_id;
    };
    assert.equal(await subject(), null);
    await approveOwnerDeviceAuthorization(body.user_code, scopeFor(world.people.A.subject));
    assert.equal(await subject(), world.people.A.subject);
  } finally {
    await world.close();
  }
});
