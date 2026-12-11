// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
before(async () => { world = await startPeopleWorld(); });
after(async () => { await world?.close(); });

// A marker only counts when it stands alone: person B's subject "owner_b" is a prefix of the public
// capability names "owner_bearer_accepted"/"mcp_owner_bearer_rejected" in the AS metadata, which is
// not a leak. A leaked marker in JSON or text is delimited by non-identifier bytes.
function containsMarker(body: Buffer, marker: string): boolean {
  const needle = Buffer.from(marker);
  const identifierByte = (byte: number | undefined) =>
    byte !== undefined &&
    ((byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) || byte === 95 || byte === 45);
  for (let at = body.indexOf(needle); at !== -1; at = body.indexOf(needle, at + 1)) {
    if (!identifierByte(body[at - 1]) && !identifierByte(body[at + needle.length])) return true;
  }
  return false;
}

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
        assert.ok(marker && !containsMarker(body, marker), "public bytes contain a private fixture marker");
      }
    }
    return body;
  }));
  assert.deepEqual(replies[0], replies[2], "person A sees the anonymous bytes");
  assert.deepEqual(replies[1], replies[2], "person B sees the anonymous bytes");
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
