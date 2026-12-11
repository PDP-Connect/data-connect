// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { containsTarget, samePublicReply } from "./helpers/people/server-isolation.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
before(async () => { world = await startPeopleWorld(); });
after(async () => { await world?.close(); });

// Person B's subject "owner_b" is a prefix of the public capability names "owner_bearer_accepted" and
// "mcp_owner_bearer_rejected" in the AS metadata, which is not a leak, so markers match as whole tokens.
async function assertSamePublicBytes(path: string, contentType: string) {
  const people = [world.people.A, world.people.B];
  const replies = await Promise.all([...people.map(person => person.sessionCookie), null].map(async cookie => {
    const headers = new Headers({ Accept: contentType });
    if (cookie) headers.set("Cookie", cookie);
    const response = await fetch(new URL(path, world.asUrl), { headers, redirect: "manual" });
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("Content-Type")?.startsWith(contentType));
    assert.equal(response.headers.get("Set-Cookie"), null);
    assert.ok(body.length > 0);
    for (const person of people) {
      for (const marker of [person.subject, person.connectionId, person.recordKey, person.blobId]) {
        assert.ok(marker && !containsTarget(body.toString("latin1"), marker), "public bytes contain a private fixture marker");
      }
    }
    return body;
  }));
  assert.ok(samePublicReply(replies), "person A, person B and a caller with no session see the same bytes");
}

test("AS GET /", async () => {
  await assertSamePublicBytes("/", "application/json");
});

test("AS GET /.well-known/oauth-authorization-server", async () => {
  await assertSamePublicBytes("/.well-known/oauth-authorization-server", "application/json");
});

test("AS GET /__pdpp/fonts/InterVariable-Italic.d6f1f6a172d9e588.ttf", async () => {
  await assertSamePublicBytes("/__pdpp/fonts/InterVariable-Italic.d6f1f6a172d9e588.ttf", "font/ttf");
});

test("AS GET /__pdpp/fonts/InterVariable.4989b125924991b9.ttf", async () => {
  await assertSamePublicBytes("/__pdpp/fonts/InterVariable.4989b125924991b9.ttf", "font/ttf");
});

test("AS GET /__pdpp/hosted-ui.css", async () => {
  await assertSamePublicBytes("/__pdpp/hosted-ui.css", "text/css");
});
