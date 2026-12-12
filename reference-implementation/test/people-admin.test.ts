// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { getDb } from "../server/db.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import { applyRetainedSizeBlobDelta, rebuildRetainedSize } from "../server/retained-size-read-model.ts";
import { createPeopleInvite, createPeopleStore, redeemPeopleInvite, sqlAll } from "../server/stores/people-store.ts";
import { enableOidc, readOidcConfig, recordOidcTest, saveOidcDraft } from "../server/stores/people-oidc-store.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
const people = createPeopleStore();
const path = "/owner/people";
function sessionHash(cookie: string): string {
  return createHash("sha256").update(cookie.slice(cookie.indexOf("=") + 1)).digest("base64url");
}

before(async () => { world = await startPeopleWorld(); });
after(async () => { await world?.close(); });

async function exec(sql: string, params: unknown[]): Promise<void> {
  if (world.backend === "postgres") {
    let index = 0;
    await postgresQuery(sql.replace(/\?/gu, () => `$${++index}`), params);
    return;
  }
  getDb().prepare(sql).run(...params);
}

function request(route: string, cookie?: string, body?: object, accept = "application/json") {
  return fetch(new URL(route, world.asUrl), {
    redirect: "manual",
    ...(body ? { body: JSON.stringify(body), method: "POST" } : {}),
    headers: {
      Accept: accept,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
  });
}

test("only an admin's session sees People and its per-person stored bytes", async () => {
  const { A, B } = world.people;
  const owner = await people.findBySubject(A.subject);
  assert.ok(owner);
  const issuer = "https://provider.example.test";
  const providerLabel = "Pocket ID";
  const revision = await saveOidcDraft(A.subject, { issuer, clientId: "people-admin-test", clientSecret: "", label: providerLabel });
  assert.ok(revision);
  const ownerSessionHash = sessionHash(A.sessionCookie);
  assert.equal(await recordOidcTest({
    revision,
    identity: { issuer, subject: "people-admin-owner", email: "owner@provider.example.test", name: "Owner At Pocket", contact: "owner@provider.example.test" },
    personId: owner.personId,
    sessionHash: ownerSessionHash,
    testedUntil: Date.now() + 60_000,
  }), true);
  assert.equal(await enableOidc(people, {
    revision,
    personId: owner.personId,
    sessionHash: ownerSessionHash,
    passwordBackedInstallOwner: A.subject,
  }), "enabled");
  assert.equal((await readOidcConfig("active"))?.label, providerLabel);
  const firstInvite = await request("/owner/people/first-invite", A.sessionCookie, { signInName: owner.signInName });
  assert.equal(firstInvite.status, 200);
  assert.equal((await firstInvite.json() as { invitingAllowed: boolean }).invitingAllowed, true);
  const invite = await createPeopleInvite(A.subject, "Provider guest");
  assert.ok(invite);
  const joined = await redeemPeopleInvite({
    token: invite.token,
    provider: { issuer, subject: "people-admin-provider-guest", revision, contact: "guest@provider.example.test" },
  });
  assert.equal(joined.kind, "joined");
  if (joined.kind !== "joined") throw new Error("provider invite fixture must create its person");
  assert.equal((await people.findBySubject(joined.person.subjectId))?.hasVerifier, false);

  assert.equal((await request(path)).status, 401);
  const denied = await request(path, B.sessionCookie);
  const unknown = await request("/owner/people-no-such-route", B.sessionCookie);
  assert.equal(denied.status, unknown.status);
  assert.equal((await denied.text()).replace(path, "/owner/people-no-such-route"), await unknown.text());
  const bearer = await fetch(new URL(path, world.asUrl), {
    headers: { Authorization: `Bearer ${A.ownerToken}` },
  });
  assert.equal(bearer.status, 401);
  // A person with nothing connected stores nothing: 0, before any recount. Unknown versus measured is checked below.
  const beforeRecount = (await (await request(path, A.sessionCookie)).json()) as { people: { name: string; storageBytes: number | null }[] };
  assert.equal(beforeRecount.people.find((entry) => entry.name === "Provider guest")?.storageBytes, 0, "nothing connected is 0");
  await rebuildRetainedSize();
  const response = await request(path, A.sessionCookie);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const raw = await response.text();
  const { people: entries } = JSON.parse(raw);
  for (const person of [A, B]) {
    const stored = await people.findBySubject(person.subject);
    const entry = entries.find((candidate: { name: string }) => candidate.name === stored?.name);
    assert.ok(entry, person.id);
    assert.deepEqual(Object.keys(entry).sort(), ["hasPicture", "name", "role", "signInContact", "signInMethod", "signInName", "state", "storageBytes", "storageMeasuredAt"]);
    const value: unknown = entry.storageMeasuredAt;
    assert.ok(value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value), "storageMeasuredAt must be an ISO timestamp or null");
    assert.equal(entry.signInContact, person.id === "A" ? "owner@provider.example.test" : null, "the service's email shows only for a person linked to it");
    assert.equal(stored?.name, person.id === "A" ? "Owner At Pocket" : "B", "linking gives a person on the default name the service's name; nobody else changes");
    assert.equal(entry.signInName, stored?.signInName);
    assert.equal(entry.signInMethod, person.id === "A" ? "Password and Pocket ID" : "Password");
    assert.equal(entry.role, person.admin ? "admin" : "person");
    assert.equal(entry.state, "active");
    assert.ok(entry.storageBytes > 0, person.id);
    for (const marker of [person.connectionId, person.recordKey, person.ownerToken, person.app.grantId, person.pushEndpoint]) {
      assert.ok(!raw.includes(marker), "People exposes totals only");
    }
  }
  const providerPerson = await people.findBySubject(joined.person.subjectId);
  assert.ok(providerPerson);
  // A person with no connection, or only a connection that holds nothing, stores nothing: 0. A connection written to
  // but not yet measured makes the size unknown (null), never a made-up 0, until a measurement: then its figure.
  // The roster tells unknown from zero.
  const rosterEntry = async () => ((await (await request(path, A.sessionCookie)).json()) as { people: { name: string; storageBytes: number | null }[] }).people
    .find((candidate) => candidate.name === providerPerson.name);
  assert.equal((await rosterEntry())?.storageBytes, 0, "no connection: nothing stored");
  await exec(
    "INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at) VALUES(?, ?, ?, 'Empty', 'account', 'binding-empty', '2026-01-01', '2026-01-01')",
    ["cin_people_admin_empty", joined.person.subjectId, A.connectorId]
  );
  assert.equal((await rosterEntry())?.storageBytes, 0, "a connection that holds nothing: zero, with no recount");
  // A first write's size row (dirty, no measurement yet), as a save leaves it before any refresh.
  await exec("INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty) VALUES(?, ?, 1)", ["cin_people_admin_empty", A.connectorId]);
  assert.equal((await rosterEntry())?.storageBytes, null, "written to, not yet measured: unknown");
  await rebuildRetainedSize();
  assert.equal((await rosterEntry())?.storageBytes, 0, "measured: its figure");
  const providerEntry = entries.find((candidate: { name: string }) => candidate.name === providerPerson.name);
  assert.equal(providerEntry?.signInMethod, "Pocket ID", "a person without a password uses the active linked provider");
  assert.equal(providerEntry?.signInContact, "guest@provider.example.test");
  assert.equal(providerPerson.name, "Provider guest", "the invitation's name stays the person's name");
  const [source] = await sqlAll<{ name_source: string }>("SELECT name_source FROM people WHERE subject_id = ?", [providerPerson.subjectId]);
  assert.equal(source?.name_source, "invite", "an invitation's name is the admin's, not the person's own choice");
  // The first redemption through the service takes the service's verified name at once.
  const named = await createPeopleInvite(A.subject, "Named guest");
  assert.ok(named);
  const namedJoin = await redeemPeopleInvite({
    token: named.token,
    provider: { issuer, subject: "people-admin-named-guest", revision, contact: "named@provider.example.test", name: "Guest At Pocket" },
  });
  assert.equal(namedJoin.kind, "joined");
  if (namedJoin.kind !== "joined") throw new Error("provider invite fixture must create its person");
  assert.equal(namedJoin.person.name, "Guest At Pocket", "the person's first visit already shows the service's name");
  const [namedSource] = await sqlAll<{ name_source: string }>("SELECT name_source FROM people WHERE subject_id = ?", [namedJoin.person.subjectId]);
  assert.equal(namedSource?.name_source, "provider");

  const aId = (await people.findBySubject(A.subject))?.name;
  const bId = (await people.findBySubject(B.subject))?.name;
  const amount = (items: { name: string; storageBytes: number | null }[], id: string | undefined) =>
    items.find((entry) => entry.name === id)?.storageBytes;
  const aBytes = amount(entries, aId);
  const bBytes = amount(entries, bId);
  assert.ok(aBytes && bBytes);
  await applyRetainedSizeBlobDelta({
    blobBytesDelta: 731,
    connectorId: B.connectorId,
    connectorInstanceId: B.connectionId,
    stream: "attachments",
  });
  const { people: updated } = (await (await request(path, A.sessionCookie)).json()) as {
    people: { name: string; storageBytes: number | null }[];
  };
  // The list shows the last fully measured size until a recount runs; a delta does not move it.
  assert.equal(amount(updated, aId), aBytes);
  assert.equal(amount(updated, bId), bBytes);

  const html = await request(path, A.sessionCookie, undefined, "text/html");
  assert.equal(html.status, 200);
  const page = await html.text();
  assert.doesNotMatch(page, /Last signed in|Webhook sends recorded/iu);
  assert.match(page, /Sign-in name/u);
  assert.match(page, /Sign-in method/u);
  assert.match(page, /Password and Pocket ID/u);
  assert.match(page, /Pocket ID/u);
  assert.match(page, /owner@provider\.example\.test/u);
  assert.match(page, /Make admin/u);
  assert.match(page, /queued events are dropped/iu);
  assert.match(page, /already under way may still be sent/iu);
  assert.doesNotMatch(page, /nothing more (?:is|will be) sent|no longer sent/iu);
});

test("a person cannot promote themself and simultaneous demotions leave one active admin", async () => {
  const { A, B } = world.people;
  const a = await people.findBySubject(A.subject);
  const b = await people.findBySubject(B.subject);
  assert.ok(a && b);
  const role = (id: string) => `${path}/${id}/role`;
  assert.equal((await request(role(b.personId), B.sessionCookie, { role: "admin" })).status, 404);
  assert.equal((await request(role(a.personId), A.sessionCookie, { role: "person" })).status, 409);
  assert.equal((await request(role(b.personId), A.sessionCookie, { role: "admin" })).status, 204);
  const responses = await Promise.all([
    request(role(b.personId), A.sessionCookie, { role: "person" }),
    request(role(a.personId), B.sessionCookie, { role: "person" }),
  ]);
  assert.equal(responses.filter(({ status }) => status === 204).length, 1);
  assert.ok(responses.some(({ status }) => status === 403 || status === 404));
  const [afterA, afterB] = await Promise.all([people.findBySubject(A.subject), people.findBySubject(B.subject)]);
  assert.notEqual(afterA?.isAdmin, afterB?.isAdmin);
  const winner = afterA?.isAdmin ? A : B;
  const loser = winner === A ? B : A;
  assert.equal((await request(path, winner.sessionCookie)).status, 200);
  assert.equal((await request(path, loser.sessionCookie)).status, 404);

  // This world is shared by the following test. Restore its original admin
  // roles so the Pause-form test does not depend on which concurrent demotion won.
  if (winner !== A) {
    assert.equal((await request(role(a.personId), winner.sessionCookie, { role: "admin" })).status, 204);
  }
  assert.equal((await request(role(b.personId), A.sessionCookie, { role: "person" })).status, 204);
  assert.equal((await people.findBySubject(A.subject))?.isAdmin, true);
  assert.equal((await people.findBySubject(B.subject))?.isAdmin, false);
});

test("hosted People actions submit the CSRF field the server validates", async () => {
  const { A, B } = world.people;
  const target = await people.findBySubject(B.subject);
  assert.ok(target);
  const page = await request(path, A.sessionCookie, undefined, "text/html");
  assert.equal(page.status, 200);
  const html = await page.text();
  const form = html.match(
    new RegExp(`<form method="POST" action="${path}/${target.personId}/access">([\\s\\S]*?)<button[^>]*>Pause access</button>`),
  );
  assert.ok(form, "the active person's Pause form is present");
  const csrf = form[1]?.match(/name="_csrf" value="([^"]+)"/u)?.[1];
  assert.ok(csrf, "the form uses the server's CSRF field name");
  assert.doesNotMatch(html, /name="csrf_token"/u);
  const csrfCookie = page.headers.getSetCookie()
    .find((value) => value.startsWith("pdpp_owner_csrf="))
    ?.split(";", 1)[0];
  assert.ok(csrfCookie, "the page issues the matching CSRF cookie");
  try {
    const response = await fetch(
      new URL(`${path}/${target.personId}/access`, world.asUrl),
      {
        body: new URLSearchParams({ _csrf: csrf, action: "pause" }),
        headers: {
          Accept: "text/html",
          Cookie: `${A.sessionCookie}; ${csrfCookie}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        method: "POST",
        redirect: "manual",
      },
    );
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("Location"), path);
    assert.ok((await people.findBySubject(B.subject))?.pausedAt);
  } finally {
    const restored = await request(
      `${path}/${target.personId}/access`,
      A.sessionCookie,
      { action: "restore" },
    );
    assert.equal(restored.status, 204);
  }
});
