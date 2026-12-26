// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every route that can end a permission is named here, as one that asks keep or delete for each permission it ends
 * (`endings`, each tried through the real server) or as one that does not, with the reason (`separate`). The routes
 * are found in the source, so a new one fails this file until it is put in one of the two.
 *
 * The backend follows PDPP_TEST_POSTGRES_URL (SQLite when unset); run the file both ways.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import {
  approveGrant,
  getPendingConsent,
  initiateGrant,
  parsePendingConsentRequestUri,
  registerDynamicClient,
} from "../server/auth.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { listOwnerGrantsForEnding } from "../server/stores/owner-ending-storage.ts";
import { sqlAll } from "../server/stores/people-store.ts";
import { findEndingReach } from "./helpers/ending-routes.ts";
import { gmailManifest, type Person, type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
before(async () => {
  world = await startPeopleWorld();
});
after(async () => {
  await world?.close();
});

/** The functions and context properties that carry an ending from `server/auth.ts` to a route. */
const FOLLOW = [
  "revokeGrant",
  "revokeGrantPackage",
  "endAppAccess",
  "endGrantInPostgresTransaction",
  "endGrantInSqliteTransaction",
  "changePersonAccess",
  "deleteCimdDocument",
  "deleteRegisteredClient",
  "endAccess",
  "endLeaverAccess",
  "endOwnerAccess",
  "executeAsDcrDelete",
  "executeAsGrantRevoke",
  "grantLifecycleDependencies",
  "inOneTransaction",
  "ownerEndingDependencies",
  "revokePresentedToken",
  "as-grant-lifecycle.ts:dependenciesFor",
  "as-token-revocation.ts:revoke",
];
/** Names that reach an ending in the source but are not a way for a new route to get one. */
const DECIDED = [
  // A client document whose security fields changed: the server ends its access by itself, on any lookup of the app.
  "revokeCimdClientAccessForSecurityMetadataChange",
  "onSecurityRelevantMetadataChange",
  // The start of the server, before any route is open: what is not its own under a reserved client name ends.
  "endOutsideAccessUnderReservedNames",
  // Uses `inOneTransaction` only to record the tokens of a person who was removed long ago.
  "purgeExpiredPeople",
  // Store methods behind `revokeGrantPackage` and the lifecycle operation, both followed above.
  "markPackageRevokedCascade",
  "assessOrdered",
  "authenticate",
  // Where the server hands the two app-facing route modules their endings; followed inside those modules.
  "index.ts:dependenciesFor",
  "index.ts:revoke",
];

const separate: Readonly<Record<string, string>> = {
  "POST /oauth/revoke": "The app ends its own access; the choice is the owner's and is offered to them afterwards.",
  "POST /oauth/grant-lifecycle": "The app ends or replaces its own access; the owner is not the one acting.",
  "POST /oauth/authorize/consent-challenges/:challenge/accept":
    "Server clean-up: a hosted approval that failed part way takes back what it had just issued.",
  "POST /oauth/authorize/mcp-package":
    "Server clean-up: a hosted approval that failed part way takes back what it had just issued.",
  "POST /oauth/authorize/mcp-package/confirm":
    "Server clean-up: a hosted approval that failed part way takes back what it had just issued.",
  "POST /owner/people/:personId/access":
    "An admin pauses or removes somebody else: nothing is chosen for that person, who is offered the choice later.",
};

const statusOf = async (grantId: string) =>
  (await sqlAll<{ status: string }>("SELECT status FROM grants WHERE grant_id = ?", [grantId]))[0]?.status;

async function lifecycleOf(person: Person, grantIds: readonly string[]) {
  const rows = await listOwnerGrantsForEnding(personScopeFromCheckedSubject(person.subject, "owner_session"));
  return Promise.all(grantIds.map(async (grantId) => {
    const row = rows.find((candidate) => candidate.grant_id === grantId);
    return [await statusOf(grantId), row?.erasure ? "delete" : (row?.disposition ?? null)];
  }));
}

async function approve(person: Person, clientId: string, issuerBase = world.asUrl): Promise<string> {
  const init = await initiateGrant({
    authorization_details: [{
      access_mode: "continuous",
      purpose_code: "https://pdpp.dev/purpose/personalization",
      purpose_description: "plan trips",
      source: { id: gmailManifest().source.id },
      streams: [{ fields: ["id", "received_at", "subject"], instance_ids: [person.connectionId], name: "messages" }],
      type: "https://pdpp.dev/data-access",
    }],
    client_id: clientId,
  }, { issuerBase });
  const code = parsePendingConsentRequestUri(init.request_uri);
  assert.ok(code);
  const review = await getPendingConsent(code, { finalizeReview: true, subjectId: person.subject });
  const approved = await approveGrant(code, person.subject, { approval_review_revision: review?.reviewRevision });
  const grantId = (approved.grant as { grant_id?: string }).grant_id;
  assert.ok(grantId);
  return grantId;
}

async function registeredApp(person: Person) {
  const registered = await registerDynamicClient(
    { client_name: "Trip planner", token_endpoint_auth_method: "none" },
    { issuer_subject_id: person.subject },
  );
  const clientId = registered.client_id as string;
  return { clientId, grantIds: [await approve(person, clientId), await approve(person, clientId)] };
}

function send(method: string, path: string, headers: Record<string, string>, body?: object) {
  return fetch(new URL(path, world.asUrl), {
    method,
    redirect: "manual",
    headers: { Accept: "application/json", ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

interface Attempt {
  readonly grantIds: readonly string[];
  readonly person: Person;
  /** Sends the ending with these answers; `undefined` sends none. */
  readonly end: (answers?: Readonly<Record<string, string>>) => Promise<Response>;
}

/** Nothing ends on no answer, one missing or an invalid one; the complete set ends everything with each answer saved. */
async function asksForEveryPermission({ grantIds, person, end }: Attempt): Promise<void> {
  const complete = Object.fromEntries(grantIds.map((grantId, index) => [grantId, index === 0 ? "delete" : "keep"]));
  const refused: (Record<string, string> | undefined)[] = [
    undefined,
    Object.fromEntries(Object.entries(complete).slice(1)),
    { ...complete, [grantIds[0] as string]: "later" },
  ];
  for (const answers of refused) {
    const reply = await end(answers);
    assert.equal(reply.status, 400, `${JSON.stringify(answers)}: ${await reply.text()}`);
    assert.deepEqual(await lifecycleOf(person, grantIds), grantIds.map(() => ["active", null]), JSON.stringify(answers));
  }
  const reply = await end(complete);
  assert.ok(reply.ok, `${reply.status}: ${await reply.text()}`);
  assert.deepEqual(await lifecycleOf(person, grantIds), grantIds.map((grantId) => ["revoked", complete[grantId]]));
}

// In order: leaving comes last, because the person is gone afterwards.
const endings: Readonly<Record<string, () => Promise<void>>> = {
  "POST /_ref/access-endings": async () => {
    const person = world.people.A;
    const app = await registeredApp(person);
    await asksForEveryPermission({
      person,
      grantIds: app.grantIds,
      end: (dispositions) => send("POST", "/_ref/access-endings", { Cookie: person.sessionCookie },
        { action: "disconnect_client", client_id: app.clientId, ...(dispositions ? { dispositions } : {}) }),
    });
  },
  "POST /grants/:grantId/revoke": async () => {
    const person = world.people.A;
    const app = await registeredApp(person);
    const grantId = app.grantIds[0] as string;
    await asksForEveryPermission({
      person,
      grantIds: [grantId],
      // One permission, one field: an empty body is "one missing".
      end: (answers) => send("POST", `/grants/${grantId}/revoke`, { Authorization: `Bearer ${person.ownerToken}` },
        answers && (answers[grantId] ? { pdpp_disposition: answers[grantId] } : {})),
    });
  },
  "DELETE /_ref/cimd-client-documents/:documentId": async () => {
    const person = world.people.A;
    // A client document's id is an https address, so requests arrive as if through the install's public address.
    const publicAddress = { "X-Forwarded-Host": "issuer.example", "X-Forwarded-Proto": "https" };
    const priorPublicUrl = process.env.AS_PUBLIC_URL;
    process.env.AS_PUBLIC_URL = "https://issuer.example";
    try {
      const headers = { Cookie: person.sessionCookie, ...publicAddress };
      const created = await send("POST", "/_ref/cimd-client-documents", headers,
        { client_name: "Hosted trip planner", redirect_uris: ["http://localhost:1455/cb"] });
      assert.equal(created.status, 201);
      const { client_id: clientId, document_id: documentId } = (await created.json()) as Record<string, string>;
      await asksForEveryPermission({
        person,
        grantIds: [
          await approve(person, clientId as string, "https://issuer.example"),
          await approve(person, clientId as string, "https://issuer.example"),
        ],
        end: (dispositions) => send("DELETE", `/_ref/cimd-client-documents/${encodeURIComponent(documentId as string)}`,
          headers, dispositions && { dispositions }),
      });
    } finally {
      if (priorPublicUrl === undefined) delete process.env.AS_PUBLIC_URL;
      else process.env.AS_PUBLIC_URL = priorPublicUrl;
    }
  },
  "DELETE /oauth/register/:clientId": async () => {
    const person = world.people.A;
    const app = await registeredApp(person);
    await asksForEveryPermission({
      person,
      grantIds: app.grantIds,
      end: (dispositions) => send("DELETE", `/oauth/register/${encodeURIComponent(app.clientId)}`,
        { Cookie: person.sessionCookie }, dispositions && { dispositions }),
    });
  },
  "POST /owner/people/leave": async () => {
    const person = world.people.B;
    const app = await registeredApp(person);
    await asksForEveryPermission({
      person,
      grantIds: [person.app.grantId, ...app.grantIds],
      end: (dispositions) => send("POST", "/owner/people/leave", { Cookie: person.sessionCookie },
        dispositions ? { dispositions } : {}),
    });
  },
};

test("every route that can end a permission is in one of the two lists", () => {
  const reach = findEndingReach(FOLLOW, DECIDED);
  assert.deepEqual(reach.unlisted, [], "follow each new way to an ending, or say why it is not one");
  assert.deepEqual(reach.routes, [...Object.keys(endings), ...Object.keys(separate)].sort());
  const registered = new Set(
    [world.server.asServer, world.server.rsServer].flatMap((server) =>
      (server as unknown as { __pdppRegisteredRoutes: { method: string; url: string }[] }).__pdppRegisteredRoutes
        .map((route) => `${route.method.toUpperCase()} ${route.url}`)),
  );
  assert.deepEqual(reach.routes.filter((route) => !registered.has(route)), [], "each is a route the server serves");
});

for (const [route, attempt] of Object.entries(endings)) {
  test(`${route} ends nothing until every permission has its answer`, attempt);
}
