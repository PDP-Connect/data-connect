// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/performance/useTopLevelRegex: This focused test keeps assertion regexes local to each oracle.

// PDPP Core "Selection request": an omitted `instance_ids` never means every account. With two or more eligible
// accounts the authorization server asks the owner to choose one before the final review, binds that choice in the
// review revision, and refuses the approval if the chosen account is gone.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import {
  approveGrant,
  choosePendingConsentAccount,
  getPendingConsent,
  parsePendingConsentRequestUri,
  registerConnector,
  seedPreRegisteredClients,
} from "../server/auth.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const REFERENCE_IMPL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_ID = "account_choice_fixture_client";
const SOURCE_ID = "https://sources.example.test/account-choice/spotify";
const WORK = "cin_choice_work";
const HOME = "cin_choice_home";
const THEIRS = "cin_choice_theirs";
const OWNER = "owner_local";
const PASSWORD = "account-choice-test-password";
const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

type Backend = "sqlite" | "postgres";

interface Server {
  asPort: number;
  asServer: { close: (callback: () => void) => void; closeAllConnections?: () => void };
  rsServer: { close: (callback: () => void) => void; closeAllConnections?: () => void };
}

interface World {
  backend: Backend;
  origin: string;
  session: string;
}

const manifest = JSON.parse(
  readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"), "utf8")
) as Record<string, unknown> & { connector_id: string };
const CONNECTOR_ID = canonicalConnectorKey(manifest.connector_id) ?? manifest.connector_id;

const DECLARATION = {
  declaration_version: "account-choice-test-v1",
  display: { name: "Spotify" },
  protocol_version: "0.1.0",
  publisher: { id: "https://publishers.example.test/reference" },
  source: { id: SOURCE_ID, kind: "connector" },
  streams: [
    {
      name: "top_artists",
      primary_key: ["id"],
      schema: { properties: { id: { type: "string" }, name: { type: "string" } }, type: "object" },
      selection: { fields: true, resources: false },
      semantics: "mutable_state",
      views: [{ fields: ["id", "name"], id: "basic", label: "Basic" }],
    },
  ],
};

async function addAccount(connectorInstanceId: string, displayName: string, ownerSubjectId = OWNER): Promise<void> {
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().upsert({
    connectorId: CONNECTOR_ID,
    connectorInstanceId,
    createdAt: now,
    displayName,
    ownerSubjectId,
    sourceBinding: { fixture: connectorInstanceId },
    sourceBindingKey: connectorInstanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
}

async function removeAccount(connectorInstanceId: string): Promise<void> {
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().updateStatus(connectorInstanceId, {
    revokedAt: now,
    status: "revoked",
    updatedAt: now,
  });
}

async function close(server: Server): Promise<void> {
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  await Promise.all(
    [server.asServer, server.rsServer].map((srv) => new Promise<void>((resolve) => srv.close(() => resolve())))
  );
}

async function inWorld(backend: Backend, accounts: [string, string][], run: (world: World) => Promise<void>) {
  const body = async (databaseUrl?: string) => {
    const server = (await startServer({
      asPort: 0,
      rsPort: 0,
      dbPath: ":memory:",
      ownerAuthPassword: PASSWORD,
      quiet: true,
      ...(databaseUrl ? { databaseUrl, storageBackend: "postgres" as const } : {}),
      ...TEST_INTROSPECTION_SERVER_OPTS,
    })) as Server;
    try {
      const origin = `http://127.0.0.1:${server.asPort}`;
      const login = await fetch(`${origin}/owner/login`, {
        body: JSON.stringify({ password: PASSWORD }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
        redirect: "manual",
      });
      const session = login.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith("pdpp_owner_session="))
        ?.split(";")[0];
      assert.ok(session, "owner signed in");
      await registerConnector({ ...manifest, source_declaration: DECLARATION });
      await seedPreRegisteredClients([
        { client_id: CLIENT_ID, client_name: "Account Choice Fixture", registration_mode: "pre_registered_public" },
      ]);
      for (const [id, name] of accounts) await addAccount(id, name);
      await run({ backend, origin, session });
    } finally {
      await close(server);
    }
  };
  if (backend === "sqlite") return body();
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: "pdpp_test_account_choice",
    },
    body
  );
}

function onEachBackend(
  name: string,
  accounts: [string, string][],
  run: (world: World, t: TestContext) => Promise<void>
): void {
  for (const backend of ["sqlite", "postgres"] as const) {
    test(`${name} (${backend})`, { skip: backend === "postgres" && !POSTGRES_URL }, (t) =>
      inWorld(backend, accounts, (world) => run(world, t))
    );
  }
}

const TWO: [string, string][] = [
  [WORK, "Work music"],
  [HOME, "Home music"],
];

/** Stages a request the way an app does, naming no account unless `instanceIds` is given. */
async function stage(world: World, instanceIds?: string[]): Promise<{ deviceCode: string; requestUri: string }> {
  const response = await fetch(`${world.origin}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          source: { id: SOURCE_ID, kind: "connector" },
          streams: [{ name: "top_artists", view: "basic", ...(instanceIds ? { instance_ids: instanceIds } : {}) }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: CLIENT_ID,
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  const requestUri = (JSON.parse(text) as { request_uri: string }).request_uri;
  const deviceCode = parsePendingConsentRequestUri(requestUri);
  assert.ok(deviceCode);
  return { deviceCode, requestUri };
}

interface View {
  accountChoice?: { instanceIds: string[] };
  resolvedStreams?: { instance_ids?: string[] }[] | null;
  reviewRevision?: string | null;
}

const view = async (deviceCode: string, finalizeReview = false): Promise<View> => {
  const pending = await getPendingConsent(deviceCode, { subjectId: OWNER, ...(finalizeReview && { finalizeReview }) });
  assert.ok(pending);
  return pending as View;
};

const choose = (deviceCode: string, instanceId: string, subjectId = OWNER) =>
  choosePendingConsentAccount(deviceCode, { instanceId, scope: personScopeFromCheckedSubject(subjectId, "owner_session") });

async function count(world: World, table: "grants" | "tokens"): Promise<number> {
  if (world.backend === "postgres") {
    return Number((await postgresQuery<{ n: string }>(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0]?.n);
  }
  return (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

onEachBackend("two accounts and none named: the owner is asked, and the grant holds only the chosen one", TWO, async (world) => {
  const { deviceCode } = await stage(world);
  const asked = await view(deviceCode);
  assert.deepEqual([...(asked.accountChoice?.instanceIds ?? [])].sort(), [HOME, WORK]);
  assert.ok(!asked.reviewRevision, "nothing is reviewed before an account is chosen");

  await choose(deviceCode, HOME);
  const chosen = await view(deviceCode);
  assert.equal(chosen.accountChoice, undefined);
  assert.deepEqual(chosen.resolvedStreams?.map((stream) => stream.instance_ids), [[HOME]]);

  const reviewed = await view(deviceCode, true);
  assert.deepEqual(reviewed.resolvedStreams?.map((stream) => stream.instance_ids), [[HOME]]);
  const { grant } = await approveGrant(deviceCode, OWNER, { approval_review_revision: reviewed.reviewRevision });
  assert.deepEqual((grant.streams as { instance_ids: string[] }[]).map((stream) => stream.instance_ids), [[HOME]]);
});

onEachBackend("a new choice voids the review of the earlier one", TWO, async (world) => {
  const { deviceCode } = await stage(world);
  await choose(deviceCode, HOME);
  const first = await view(deviceCode, true);
  await choose(deviceCode, WORK);
  await assert.rejects(
    () => approveGrant(deviceCode, OWNER, { approval_review_revision: first.reviewRevision }),
    /review/i
  );
  const second = await view(deviceCode, true);
  assert.notEqual(second.reviewRevision, first.reviewRevision);
  assert.deepEqual(second.resolvedStreams?.map((stream) => stream.instance_ids), [[WORK]]);
});

onEachBackend("only an account the server offered can be chosen", TWO, async (world) => {
  await addAccount(THEIRS, "Someone else", "owner_other");
  const { deviceCode } = await stage(world);
  assert.deepEqual([...((await view(deviceCode)).accountChoice?.instanceIds ?? [])].sort(), [HOME, WORK]);
  for (const outside of ["cin_choice_unknown", THEIRS, ""]) {
    await assert.rejects(() => choose(deviceCode, outside), /choose|account/i, `'${outside}' is refused`);
  }
  assert.ok((await view(deviceCode)).accountChoice, "a refused choice stores nothing");
  await addAccount("cin_choice_gone", "Removed");
  await removeAccount("cin_choice_gone");
  await assert.rejects(() => choose(deviceCode, "cin_choice_gone"), /listed/, "one's own removed account");
});

onEachBackend("a choice stored for one person does not apply to another", TWO, async (world) => {
  await addAccount(THEIRS, "Someone else", "owner_other");
  await addAccount("cin_choice_theirs_2", "Someone else too", "owner_other");
  const { deviceCode } = await stage(world);
  await choose(deviceCode, HOME);
  const other = (await getPendingConsent(deviceCode, { subjectId: "owner_other" })) as View;
  assert.deepEqual([...(other.accountChoice?.instanceIds ?? [])].sort(), [THEIRS, "cin_choice_theirs_2"]);
});

onEachBackend("an account removed between the choice and the review is asked about again", TWO, async (world) => {
  const { deviceCode } = await stage(world);
  await choose(deviceCode, HOME);
  await removeAccount(HOME);
  const again = await view(deviceCode, true);
  assert.deepEqual(again.accountChoice?.instanceIds, [WORK], "the other account is not taken without asking");
  assert.ok(!again.reviewRevision);
});

onEachBackend("an account removed between the review and the approval refuses the approval", TWO, async (world) => {
  const { deviceCode } = await stage(world);
  await choose(deviceCode, HOME);
  const reviewed = await view(deviceCode, true);
  await removeAccount(HOME);
  await assert.rejects(
    () => approveGrant(deviceCode, OWNER, { approval_review_revision: reviewed.reviewRevision }),
    /stale|eligible|review/i
  );
  assert.equal(await count(world, "grants"), 0);
  assert.equal(await count(world, "tokens"), 0);
  assert.deepEqual((await view(deviceCode)).accountChoice?.instanceIds, [WORK], "the page asks again");
});

onEachBackend("one account: no question", [[WORK, "Work music"]], async (world) => {
  const { deviceCode } = await stage(world);
  const pending = await view(deviceCode);
  assert.equal(pending.accountChoice, undefined);
  assert.deepEqual(pending.resolvedStreams?.map((stream) => stream.instance_ids), [[WORK]]);
  await assert.rejects(() => choose(deviceCode, WORK), /account/i, "there is nothing to choose");
});

onEachBackend("an account the app names: no question", TWO, async (world) => {
  const { deviceCode } = await stage(world, [WORK]);
  const pending = await view(deviceCode);
  assert.equal(pending.accountChoice, undefined);
  assert.deepEqual(pending.resolvedStreams?.map((stream) => stream.instance_ids), [[WORK]]);
  await assert.rejects(() => choose(deviceCode, HOME), /account/i, "the owner cannot swap the account the app named");
});

onEachBackend("the page asks, takes the choice with CSRF only, and then shows the usual review", TWO, async (world) => {
  const { requestUri } = await stage(world);
  const headers = { cookie: world.session };
  const consentUrl = `${world.origin}/consent?request_uri=${encodeURIComponent(requestUri)}`;
  const asked = await fetch(consentUrl, { headers });
  const question = await asked.text();
  assert.equal(asked.status, 200, question);
  assert.match(question, /Which account do you want to share\?/);
  assert.match(question, /Work music/);
  assert.match(question, /Home music/);
  assert.equal(question.match(/type="radio" name="account"/g)?.length, 2);
  assert.doesNotMatch(question, /<input[^>]*name="account"[^>]*\schecked/, "nothing is preselected");
  assert.doesNotMatch(question, /data-approval-action="allow"/);
  assert.match(question, /action="\/consent\/deny"/);

  // The console and the owner API are told why there is no review yet.
  const jsonReview = await fetch(`${world.origin}/consent/review`, {
    body: JSON.stringify({ request_uri: requestUri }),
    headers: { ...headers, Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const refusal = (await jsonReview.json()) as { error?: { code?: string; message?: string } };
  assert.equal(jsonReview.status, 409);
  assert.equal(refusal.error?.code, "account_choice_required");
  assert.match(refusal.error?.message ?? "", /Choose which account/);

  const csrf = /name="_csrf" value="([^"]+)"/.exec(question)?.[1];
  assert.ok(csrf);
  const csrfCookie = asked.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
  const cookie = [world.session, ...csrfCookie].join("; ");
  const post = (fields: Record<string, string>, sessionCookie = cookie) =>
    fetch(`${world.origin}/consent/account`, {
      body: new URLSearchParams({ request_uri: requestUri, ...fields }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", cookie: sessionCookie },
      method: "POST",
      redirect: "manual",
    });
  assert.equal((await post({ account: HOME })).status, 403, "no CSRF token");
  assert.notEqual((await post({ _csrf: csrf, account: HOME }, "")).status, 303, "not signed in");
  assert.equal((await post({ _csrf: csrf, account: "cin_choice_unknown" })).status, 404, "as an unknown request");
  assert.equal((await post({ _csrf: csrf })).status, 404, "no account picked");
  const accepted = await post({ _csrf: csrf, account: HOME });
  assert.equal(accepted.status, 303, await accepted.text());

  const next = await (await fetch(accepted.headers.get("location")?.startsWith("http")
    ? (accepted.headers.get("location") as string)
    : `${world.origin}${accepted.headers.get("location")}`, { headers: { cookie } })).text();
  assert.doesNotMatch(next, /Which account do you want to share\?/);
  assert.match(next, /Home music/);
  assert.doesNotMatch(next, /Work music/);
  assert.match(next, /data-approval-action="allow"/);
});
