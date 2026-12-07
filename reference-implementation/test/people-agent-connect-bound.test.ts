// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A request that names a person is that person's alone. The agent-connect
 * registration has no signed-in person, so it must not hand a polling code for
 * such a request to whoever holds its URI. A request that names nobody is still
 * registered by its URI, which is how the CLI connects.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { initiateGrant, parsePendingConsentRequestUri, pendingConsentNamesPerson } from "../server/auth.ts";
import { gmailManifest, startPeopleWorld } from "./helpers/people/world.ts";

const register = (asUrl: string, requestUri: string) =>
  fetch(`${asUrl}/agent-connect`, {
    body: JSON.stringify({ request_uri: requestUri }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });

test("agent-connect refuses a request that names a person and still registers one that names nobody", async () => {
  const world = await startPeopleWorld();
  try {
    const { requestUri, deviceCode } = world.people.A.pendingConsent;
    assert.equal(await pendingConsentNamesPerson(deviceCode), true, "the seeded request names its person");

    const named = await register(world.asUrl, requestUri);
    const unknown = await register(world.asUrl, requestUri.replace(deviceCode, `${deviceCode}-nope`));
    assert.equal(named.status, 400);
    const code = async (response: Response) => {
      const { error } = (await response.json()) as { error: { code: string; message: string } };
      return { code: error.code, message: error.message };
    };
    assert.equal(unknown.status, 400);
    assert.deepEqual(await code(named), await code(unknown), "a named request is not told apart from an unknown one");

    const open = await initiateGrant({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: "an open request",
          source: { id: gmailManifest().source.id, kind: "connector" },
          streams: [{ fields: ["id"], name: "messages" }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: "longview",
    });
    const openCode = parsePendingConsentRequestUri(open.request_uri);
    assert.ok(openCode);
    assert.equal(await pendingConsentNamesPerson(openCode), false);
    const response = await register(world.asUrl, String(open.request_uri));
    assert.equal(response.status, 201);
  } finally {
    await world.close();
  }
});
