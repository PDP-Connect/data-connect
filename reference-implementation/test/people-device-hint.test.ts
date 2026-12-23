// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { scopeFor } from "./helpers/scope-for.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { approveOwnerDeviceAuthorization, introspect } from "../server/auth.ts";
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

test("the person who types the code of a command-line sign-in approves it, and nobody else can use it after that", async () => {
  const world = await startPeopleWorld();
  const { A, B } = world.people;
  const start = async () => {
    const response = await fetch(`${world.asUrl}/oauth/device_authorization`, {
      body: JSON.stringify({ client_id: "pdpp_cli" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(response.status, 200);
    return (await response.json()) as { device_code: string; user_code: string };
  };
  const answer = async (person: typeof A, path: string, userCode: string) => {
    const form = await fetch(`${world.asUrl}/device`, { headers: { accept: "text/html", cookie: person.sessionCookie } });
    const csrf = /name="_csrf" value="([^"]+)"/.exec(await form.text())?.[1] ?? "";
    const set = form.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
    return await fetch(`${world.asUrl}/device/${path}`, {
      body: new URLSearchParams({ _csrf: csrf, user_code: userCode }).toString(),
      headers: {
        accept: "text/html",
        "content-type": "application/x-www-form-urlencoded",
        cookie: [person.sessionCookie, ...set].join("; "),
        origin: world.asUrl,
      },
      method: "POST",
    });
  };
  try {
    const started = await start();
    const shown = await answer(B, "lookup", started.user_code);
    assert.equal(shown.status, 200);
    assert.match(await shown.text(), new RegExp(started.user_code));
    assert.equal((await answer(B, "approve", started.user_code)).status, 200);
    assert.notEqual((await answer(A, "lookup", started.user_code)).status, 200);
    assert.notEqual((await answer(A, "approve", started.user_code)).status, 200);

    const issued = await fetch(`${world.asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: "pdpp_cli",
        device_code: started.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(issued.status, 200);
    const { access_token: token } = (await issued.json()) as { access_token: string };
    assert.equal((await introspect(token)).subject_id, B.subject);

    const refused = await start();
    assert.equal((await answer(A, "deny", refused.user_code)).status, 200);
    assert.notEqual((await answer(B, "approve", refused.user_code)).status, 200);
  } finally {
    await world.close();
  }
});
