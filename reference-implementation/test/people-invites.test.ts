// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { issueOwnerToken } from "../server/auth.ts";
import { createPeopleStore, sqlAll } from "../server/stores/people-store.ts";
import { CREDENTIAL_ENCRYPTION_KEY_ENV, CREDENTIAL_ENCRYPTION_KEY_FILE_ENV } from "../server/stores/credential-encryption.ts";
import { DATABASE_ENCRYPTION_KEY_ENV } from "../server/sqlite-encryption.ts";
import { getStorageBackendKind } from "../server/postgres-storage.ts";
import { OWNER_SESSION_COOKIE_NAME } from "../server/owner-session.ts";
import { beginStorageEpochAfterRestore } from "../server/stores/collection-revision-store.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import {
  OWNER_PASSWORD,
  type SoloOwnerWorld,
  signInAs,
  startPeopleWorld,
} from "./helpers/people/world.ts";

let world: SoloOwnerWorld;
let admin: string;
const password = "a password specific to the invited person";
const invitePath = "/owner/people/invites";
const previewPath = "/owner/invite/preview";
const acceptPath = "/owner/invite/accept";

before(async () => {
  world = await startPeopleWorld({ soloOwner: true });
  admin = world.people.A.sessionCookie;
  // An invitation needs its sender's own name; the test that starts unnamed puts the placeholder back itself.
  assert.equal((await request("/owner/me/name", { name: "Ada" }, admin)).status, 204);
});

after(async () => world?.close());

function request(path: string, body?: object, cookie?: string): Promise<Response> {
  return fetch(new URL(path, world.asUrl), {
    ...(body ? { body: JSON.stringify(body), method: "POST" } : {}),
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
  });
}

function accept(token: string, signInName: string, cookie?: string) {
  return request(acceptPath, { token, signInName, password }, cookie);
}

async function issue(name: string, inviter = admin) {
  const before = Math.floor(Date.now() / 1000);
  const response = await request(invitePath, { name }, inviter);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const body = await response.json() as { id: string; link: string; expiresAt: number; hasOutsideAddress: boolean };
  const link = new URL(body.link);
  assert.equal(link.origin, world.asUrl);
  assert.equal(link.pathname, "/invite");
  assert.equal(link.search, "");
  const token = new URLSearchParams(link.hash.slice(1)).get("token");
  assert.ok(token);
  assert.equal(body.hasOutsideAddress, false);
  assert.ok(body.expiresAt >= before + 604800 && body.expiresAt <= Math.floor(Date.now() / 1000) + 604800);
  return { ...body, token };
}

test("inviting stays off through an ownership failure and opens when the same install passes", async () => {
  const settings = await request("/owner/people/first-invite", undefined, admin);
  assert.equal(settings.status, 200);
  assert.deepEqual(await settings.json(), {
    displayName: null,
    hasOutsideAddress: false,
    invitingAllowed: false,
    object: "first_invite_check",
    signInName: null,
  });
  assert.ok(await issueOwnerToken("stray-invite-test", { clientId: "pdpp_cli" }));
  try {
    const check = await request("/owner/people/first-invite", { signInName: "ada" }, admin);
    assert.equal(check.status, 200);
    const result = await check.json() as { invitingAllowed: boolean; ownership: { unowned: { tokens: number } } };
    assert.equal(result.invitingAllowed, false);
    assert.equal(result.ownership.unowned.tokens, 1);
    const denied = await request(invitePath, { name: "Maya" }, admin);
    assert.equal(denied.status, 409);
    assert.equal((await denied.json() as { error: { code: string } }).error.code, "first_invite_check_required");
  } finally {
    await sqlAll("DELETE FROM tokens WHERE subject_id = ? RETURNING subject_id", ["stray-invite-test"]);
  }
  const passed = await request("/owner/people/first-invite", { signInName: "ada" }, admin);
  assert.equal(passed.status, 200);
  assert.equal((await passed.json() as { invitingAllowed: boolean }).invitingAllowed, true);
});

test("an admin can list and cancel invites without exposing their secrets or anyone's sources", async () => {
  const { id, token, expiresAt } = await issue("Maya");
  const page = await request("/owner/people", undefined, admin);
  const pageBody = await page.json() as { invites: Record<string, unknown>[] };
  assert.deepEqual(pageBody.invites, [{ name: "Maya", signInName: null, signInMethod: null, role: "person", state: "invited", storageBytes: 0 }]);
  const listed = await request(invitePath, undefined, admin);
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), { invites: [{ id, name: "Maya", expiresAt }] });
  const [stored] = await sqlAll<{ token_hash: string }>("SELECT token_hash FROM people_invites WHERE invite_id = ?", [id]);
  assert.match(stored?.token_hash ?? "", /^[a-f0-9]{64}$/u);
  assert.notEqual(stored?.token_hash, token);
  const cancelled = await request(`${invitePath}/${id}/cancel`, {}, admin);
  assert.equal(cancelled.status, 204);
  const cancelledPreview = await request(previewPath, { token });
  assert.equal(cancelledPreview.status, 404);
  assert.equal((await accept(token, "maya")).status, 404);
});

test("expired invites are absent from the list and their tokens are refused", async () => {
  const { id, token } = await issue("Expired");
  await sqlAll("UPDATE people_invites SET expires_at = ? WHERE invite_id = ? RETURNING invite_id", [1, id]);
  const listed = await request(invitePath, undefined, admin);
  assert.deepEqual(await listed.json(), { invites: [] });
  const expired = await request(previewPath, { token });
  assert.equal(expired.status, 404);
  assert.equal((await accept(token, "expired")).status, 404);
  const madeUp = await request(previewPath, { token: "A".repeat(43) });
  assert.equal(madeUp.status, 404);
  assert.deepEqual(await expired.json(), await madeUp.json());
});

test("the preview says what the recovery kit unlocks: nothing without a credential key, unreadable for a key file that cannot be read, the saved sign-ins with one, and the stored data too with a database key on SQLite", async () => {
  const names = [CREDENTIAL_ENCRYPTION_KEY_ENV, CREDENTIAL_ENCRYPTION_KEY_FILE_ENV, DATABASE_ENCRYPTION_KEY_ENV];
  const saved = names.map((name) => [name, process.env[name]] as const);
  const { token } = await issue("Kit check");
  async function scope(env: Record<string, string | undefined>) {
    for (const name of names) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
    const response = await request(previewPath, { token });
    assert.equal(response.status, 200, "the preview never fails because of the kit");
    return (await response.json() as { recoveryKit: unknown }).recoveryKit;
  }
  const sqlite = getStorageBackendKind() === "sqlite";
  try {
    assert.equal(await scope({ [CREDENTIAL_ENCRYPTION_KEY_ENV]: "credential-key", [DATABASE_ENCRYPTION_KEY_ENV]: "database-key" }), sqlite ? "saved-sign-ins-and-data" : "saved-sign-ins");
    assert.equal(await scope({ [CREDENTIAL_ENCRYPTION_KEY_ENV]: "credential-key" }), "saved-sign-ins");
    assert.equal(await scope({ [DATABASE_ENCRYPTION_KEY_ENV]: "database-key" }), "none", "no credential key: no kit can be exported");
    assert.equal(await scope({}), "none");
    assert.equal(
      await scope({ [CREDENTIAL_ENCRYPTION_KEY_FILE_ENV]: "/definitely/missing/credential-key-file", [DATABASE_ENCRYPTION_KEY_ENV]: "database-key" }),
      "unreadable",
      "an unreadable key file is not a missing key, and not an error",
    );
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("the restore step cancels invites present in the backup", async () => {
  const { token } = await issue("Before restore");
  assert.equal((await request(previewPath, { token })).status, 200);
  await beginStorageEpochAfterRestore(systemScope("test"));
  assert.equal((await request(previewPath, { token })).status, 404);
});

test("an invite holder learns only that a chosen name is taken", async () => {
  const { token } = await issue("Maya");
  const taken = await accept(token, "ada");
  assert.equal(taken.status, 409);
  assert.deepEqual(await taken.json(), {
    error: { code: "sign_in_name_taken", message: "That name is taken. Try another." },
  });
  assert.equal(taken.headers.get("Set-Cookie"), null, "a refused name starts no session");
  assert.equal((await request(previewPath, { token })).status, 200, "a taken name leaves the invite usable");
});

test("only one concurrent acceptance creates a person and gives them their own session", async () => {
  const { token } = await issue("Maya");
  const preview = await request(previewPath, { token });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(Object.keys(await preview.json() as object).sort(), ["expiresAt", "invitedBy", "name", "recoveryKit"]);
  assert.equal((await request(previewPath, { token }, admin)).status, 409);
  assert.equal((await accept(token, "maya", admin)).status, 409);
  const attempts = await Promise.all([accept(token, "maya"), accept(token, "maya-other")]);
  assert.deepEqual(attempts.map((response) => response.status).sort(), [201, 404]);
  const accepted = attempts.find((response) => response.status === 201);
  assert.ok(accepted);
  const cookie = accepted.headers.getSetCookie()
    .find((entry) => entry.startsWith(`${OWNER_SESSION_COOKIE_NAME}=`))?.split(";")[0];
  assert.ok(cookie);
  assert.equal(accepted.headers.get("Cache-Control"), "no-store");
  const result = await accepted.json() as { recoveryCode: string; signInName: string };
  assert.ok(result.recoveryCode);
  const everyone = await createPeopleStore().list();
  assert.equal(everyone.length, 2);
  const invited = everyone.find((person) => person.signInName === result.signInName);
  assert.equal(invited?.hasRecoveryCode, true);
  const [source] = await sqlAll<{ name_source: string }>("SELECT name_source FROM people WHERE person_id = ?", [invited?.personId]);
  assert.equal(source?.name_source, "invite", "joining without typing a name keeps the admin's invitation name, which is not the person's own choice");
  assert.equal(invited?.isAdmin, false);
  assert.ok(invited?.lastSignedInAt);
  assert.equal((await request(previewPath, { token })).status, 404);
  assert.ok(await signInAs(world.asUrl, result.signInName, password));
  assert.ok(await signInAs(world.asUrl, "ada", OWNER_PASSWORD));
  const untouched = await issue("Third person");
  assert.equal((await request(invitePath, undefined, cookie)).status, 404);
  assert.equal((await request(invitePath, { name: "Third person" }, cookie)).status, 404);
  assert.equal((await request(`${invitePath}/${untouched.id}/cancel`, {}, cookie)).status, 404);
  assert.equal((await request(previewPath, { token: untouched.token })).status, 200);
});

test("a browser signed in here learns only whether the invite it holds is still open", async () => {
  const { token } = await issue("Nia");
  const signedIn = async (held: string) => {
    const response = await request(previewPath, { token: held }, admin);
    assert.equal(response.status, 409);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    return (await response.json() as { error: Record<string, unknown> }).error;
  };
  assert.deepEqual(await signedIn(token), { code: "already_signed_in", message: "Sign out to accept this invite.", invite: "open" });
  assert.equal((await signedIn("made-up-token")).invite, "ended");
  assert.equal((await accept(token, "nia")).status, 201);
  assert.deepEqual(await signedIn(token), { code: "already_signed_in", message: "Sign out to accept this invite.", invite: "ended" });
  // Accepting while signed in still says only that, with nothing about any invite.
  const refused = await accept(token, "nia-again", admin);
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: { code: "already_signed_in", message: "Sign out to accept this invite." } });
});

test("a name left as the invitation made it stays the admin's; an edited name is the person's own", async () => {
  const untouched = await issue("Pat");
  const edited = await issue("Quinn");
  const same = await request(acceptPath, { token: untouched.token, name: "Pat", signInName: "pat-untouched", password });
  const changed = await request(acceptPath, { token: edited.token, name: "Quinn Rivera", signInName: "quinn-edited", password });
  assert.equal(same.status, 201);
  assert.equal(changed.status, 201);
  const sources = await sqlAll<{ sign_in_name: string; name: string; name_source: string }>(
    "SELECT sign_in_name, name, name_source FROM people WHERE sign_in_name IN ('pat-untouched', 'quinn-edited') ORDER BY sign_in_name",
  );
  assert.deepEqual(sources, [
    { sign_in_name: "pat-untouched", name: "Pat", name_source: "invite" },
    { sign_in_name: "quinn-edited", name: "Quinn Rivera", name_source: "typed" },
  ]);
});

test("an admin with no name cannot invite until they add one; then the invitation, the menu and the list show it", async () => {
  async function verifyName(cookie: string, token: string, expected: string | null) {
    const preview = await request(previewPath, { token });
    assert.equal(preview.status, 200);
    assert.equal((await preview.json() as { invitedBy: unknown }).invitedBy, expected);

    const account = await request("/owner/sessions?view=account", undefined, cookie);
    assert.equal(account.status, 200);
    assert.equal((await account.json() as { name: unknown }).name, expected);

    const roster = await request("/owner/people?view=management", undefined, cookie);
    assert.equal(roster.status, 200);
    const { people } = await roster.json() as { people: { current: boolean; name: string; role: string }[] };
    const self = people.find((person) => person.current);
    assert.equal(self?.name, expected ?? "Account");
    assert.equal(self?.role, "admin", "Admin is the role, shown as the badge");
  }
  const inviteCount = async () => (await sqlAll<{ n: number | string }>("SELECT COUNT(*) AS n FROM people_invites"))[0]?.n;
  const unname = () => sqlAll(
    "UPDATE people SET name = 'Admin', name_source = 'default' WHERE subject_id = ? RETURNING subject_id",
    [world.people.A.subject],
  );

  try {
    // The install's first admin starts with the placeholder: no name to show, and no invitation until they choose one.
    assert.equal((await unname()).length, 1);
    const invitesBefore = await inviteCount();
    const refused = await request(invitePath, { name: "Robin" }, admin);
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), {
      error: {
        code: "your_name_required",
        message: "Add your name in Settings, then My sign-in, before inviting someone. The invitation shows it.",
      },
    });
    assert.equal(await inviteCount(), invitesBefore, "nothing was made");

    assert.equal((await request("/owner/me/name", { name: "Sam Rivera" }, admin)).status, 204);
    const { token } = await issue("Robin");
    await verifyName(admin, token, "Sam Rivera");

    // An invitation made before this rule, by an admin who still has the placeholder, names no one.
    assert.equal((await unname()).length, 1);
    await verifyName(admin, token, null);
    assert.equal((await request("/owner/me/name", { name: "Ada" }, admin)).status, 204);

    // Someone who typed "Admin" as their own name keeps it.
    const signInName = "chosen-admin";
    const accepted = await request(acceptPath, { token, name: "Admin", signInName, password });
    assert.equal(accepted.status, 201);
    const chosen = await createPeopleStore().findBySignInName(signInName);
    assert.ok(chosen);
    const promoted = await request(`/owner/people/${chosen.personId}/role`, { role: "admin" }, admin);
    assert.equal(promoted.status, 204);
    const chosenAdmin = await signInAs(world.asUrl, signInName, password);
    const invited = await issue("Another person", chosenAdmin);
    await verifyName(chosenAdmin, invited.token, "Admin");
  } finally {
    assert.equal((await request("/owner/me/name", { name: "Ada" }, admin)).status, 204);
  }
});

test("each person changes only their own name, and every reader shows it", async () => {
  const people = createPeopleStore();
  const stored = async (subjectId: string) => {
    const [row] = await sqlAll<{ name: string; name_source: string }>("SELECT name, name_source FROM people WHERE subject_id = ?", [subjectId]);
    assert.ok(row);
    return { name: row.name, name_source: row.name_source };
  };
  const accountName = async (cookie: string) => {
    const account = await request("/owner/sessions?view=account", undefined, cookie);
    assert.equal(account.status, 200);
    return (await account.json() as { name: unknown }).name;
  };
  const rosterName = async (subjectId: string) => {
    const person = await people.findBySubject(subjectId);
    assert.ok(person);
    const roster = await request("/owner/people?view=management", undefined, admin);
    assert.equal(roster.status, 200);
    const { people: rows } = await roster.json() as { people: { id: string; name: string }[] };
    return rows.find((row) => row.id === person.personId)?.name;
  };
  const rename = (cookie: string | undefined, body: Record<string, unknown>) => fetch(`${world.asUrl}/owner/me/name`, {
    body: JSON.stringify(body),
    headers: { Accept: "application/json", "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    method: "POST",
  });
  const access = (personId: string, action: string) => request(`/owner/people/${personId}/access`, { action }, admin);

  // Two people: the seeded admin, and someone who joined with an invitation's name.
  const adminSubject = world.people.A.subject;
  const { token } = await issue("Jordan");
  assert.equal((await accept(token, "jordan-own")).status, 201);
  const jordan = await people.findBySignInName("jordan-own");
  assert.ok(jordan);
  const jordanCookie = await signInAs(world.asUrl, "jordan-own", password);

  // The admin names themself: the stored source becomes "typed", and the menu, the roster and an invitation say it.
  assert.equal((await rename(admin, { name: "  Sam Rivera  " })).status, 204);
  assert.deepEqual(await stored(adminSubject), { name: "Sam Rivera", name_source: "typed" });
  assert.equal(await accountName(admin), "Sam Rivera");
  assert.equal(await rosterName(adminSubject), "Sam Rivera");
  const invited = await issue("Robin");
  const preview = await request(previewPath, { token: invited.token });
  assert.equal((await preview.json() as { invitedBy: unknown }).invitedBy, "Sam Rivera");

  // Jordan cannot rename the admin by any input: ids, subject and sign-in name in the body are ignored, so only
  // Jordan's own name changes. No route takes a person id for a name.
  const target = await people.findBySubject(adminSubject);
  assert.ok(target);
  const aimed = await rename(jordanCookie, {
    name: "Taken over", personId: target.personId, person_id: target.personId, subjectId: adminSubject, subject: adminSubject,
    sub: adminSubject, signInName: target.signInName, id: target.personId,
  });
  assert.equal(aimed.status, 204);
  assert.deepEqual(await stored(adminSubject), { name: "Sam Rivera", name_source: "typed" }, "the admin's name is untouched");
  assert.deepEqual(await stored(jordan.subjectId), { name: "Taken over", name_source: "typed" }, "the caller renamed only themself");
  assert.equal(await accountName(jordanCookie), "Taken over");
  assert.equal(await rosterName(jordan.subjectId), "Taken over");
  assert.equal((await request(`/owner/people/${target.personId}/name`, { name: "Taken over" }, jordanCookie)).status, 404, "no route names another person");
  assert.equal((await rename(undefined, { name: "Nobody" })).status, 401, "no session, no change");
  assert.equal(await accountName(admin), "Sam Rivera");

  // The name rule: blank or over 100 characters is refused and changes nothing.
  for (const name of ["", "   ", "x".repeat(101)]) {
    const refused = await rename(admin, { name });
    assert.equal(refused.status, 400, JSON.stringify(name));
    assert.equal((await refused.json() as { error: { code: string } }).error.code, "invalid_name");
  }
  assert.equal(await accountName(admin), "Sam Rivera", "a refused name changes nothing");
  assert.equal((await rename(admin, { name: "x".repeat(100) })).status, 204, "100 characters is allowed");
  assert.equal((await rename(admin, { name: "Sam Rivera" })).status, 204);

  // A form loaded while the person could still use it, then sent after they were paused or taken off, is refused,
  // and their name stays as it was. The form carries its own CSRF pair, as the settings page does.
  const loadForm = async (session: string) => {
    const view = await request("/owner/sessions?view=account", undefined, session);
    assert.equal(view.status, 200);
    const { csrfToken } = await view.json() as { csrfToken: string };
    const csrfCookie = view.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";", 1)[0];
    assert.ok(csrfToken && csrfCookie);
    return (name: string) => fetch(new URL("/owner/me/name", world.asUrl), {
      body: new URLSearchParams({ _csrf: csrfToken, name }),
      headers: { Accept: "application/json", Cookie: `${session}; ${csrfCookie}` },
      method: "POST",
      redirect: "manual",
    });
  };
  const jordanAgain = await signInAs(world.asUrl, "jordan-own", password);
  assert.equal((await (await loadForm(jordanAgain))("Taken over")).status, 204, "control: a current form saves");
  const pausedForm = await loadForm(jordanAgain);
  assert.equal((await access(jordan.personId, "pause")).status, 204);
  assert.equal((await pausedForm("While paused")).status, 401, "a form sent after the pause is refused");
  assert.equal(await people.setOwnName(personScopeFromCheckedSubject(jordan.subjectId, "owner_session"), "While paused"), false, "the store refuses a paused person, for a request already on its way");
  assert.equal((await access(jordan.personId, "restore")).status, 204);
  const jordanRestored = await signInAs(world.asUrl, "jordan-own", password);
  const removedForm = await loadForm(jordanRestored);
  assert.equal((await access(jordan.personId, "remove")).status, 204);
  assert.equal((await removedForm("While gone")).status, 401, "a form sent after the person was taken off is refused");
  assert.equal(await people.setOwnName(personScopeFromCheckedSubject(jordan.subjectId, "owner_session"), "While gone"), false, "the store refuses a person who was taken off");
  assert.deepEqual(await stored(jordan.subjectId), { name: "Taken over", name_source: "typed" });
});
