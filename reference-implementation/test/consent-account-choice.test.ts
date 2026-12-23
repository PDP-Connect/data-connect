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

async function addAccount(
  connectorInstanceId: string,
  displayName: string,
  ownerSubjectId = OWNER,
  connectorId = CONNECTOR_ID
): Promise<void> {
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().upsert({
    connectorId,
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
    test(`${name} (${backend})`, { skip: backend === "postgres" && !POSTGRES_URL ? "PDPP_TEST_POSTGRES_URL unset" : false }, (t) =>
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
  accountChoice?: { questions: { chosenAccountGone: boolean; index: number; instanceIds: string[] }[] };
  resolvedStreams?: { instance_ids?: string[] }[] | null;
  reviewRevision?: string | null;
}

const view = async (deviceCode: string, finalizeReview = false): Promise<View> => {
  const pending = await getPendingConsent(deviceCode, { subjectId: OWNER, ...(finalizeReview && { finalizeReview }) });
  assert.ok(pending);
  return pending as View;
};

const choose = (deviceCode: string, instanceId: string, subjectId = OWNER) =>
  choosePendingConsentAccount(deviceCode, { instanceIds: instanceId ? { "0": instanceId } : {}, scope: personScopeFromCheckedSubject(subjectId, "owner_session") });

async function count(world: World, table: "grants" | "tokens"): Promise<number> {
  if (world.backend === "postgres") {
    return Number((await postgresQuery<{ n: string }>(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0]?.n);
  }
  return (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

onEachBackend("two accounts and none named: the owner is asked, and the grant holds only the chosen one", TWO, async (world) => {
  const { deviceCode } = await stage(world);
  const asked = await view(deviceCode);
  assert.deepEqual([...(asked.accountChoice?.questions[0]?.instanceIds ?? [])].sort(), [HOME, WORK]);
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
  assert.deepEqual([...((await view(deviceCode)).accountChoice?.questions[0]?.instanceIds ?? [])].sort(), [HOME, WORK]);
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
  assert.deepEqual([...(other.accountChoice?.questions[0]?.instanceIds ?? [])].sort(), [THEIRS, "cin_choice_theirs_2"]);
});

onEachBackend("an account removed between the choice and the review is asked about again", TWO, async (world) => {
  const { deviceCode } = await stage(world);
  await choose(deviceCode, HOME);
  await removeAccount(HOME);
  const again = await view(deviceCode, true);
  assert.deepEqual(again.accountChoice?.questions[0]?.instanceIds, [WORK], "the other account is not taken without asking");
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
  assert.deepEqual((await view(deviceCode)).accountChoice?.questions[0]?.instanceIds, [WORK], "the page asks again");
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
  assert.equal(question.match(/type="radio" name="account_0"/g)?.length, 2);
  assert.doesNotMatch(question, /<input[^>]*name="account_0"[^>]*\schecked/, "nothing is preselected");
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
  assert.equal((await post({ account_0: HOME })).status, 403, "no CSRF token");
  assert.notEqual((await post({ _csrf: csrf, account_0: HOME }, "")).status, 303, "not signed in");
  assert.equal((await post({ _csrf: csrf, account_0: "cin_choice_unknown" })).status, 404, "as an unknown request");
  assert.equal((await post({ _csrf: csrf })).status, 404, "no account picked");
  const accepted = await post({ _csrf: csrf, account_0: HOME });
  assert.equal(accepted.status, 303, await accepted.text());

  const next = await (await fetch(accepted.headers.get("location")?.startsWith("http")
    ? (accepted.headers.get("location") as string)
    : `${world.origin}${accepted.headers.get("location")}`, { headers: { cookie } })).text();
  assert.doesNotMatch(next, /Which account do you want to share\?/);
  assert.match(next, /Home music/);
  assert.doesNotMatch(next, /Work music/);
  assert.match(next, /data-approval-action="allow"/);
});

// A request for several sources: one question for each source that needs it, before the usual review.

const secondSource = JSON.parse(
  readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/reddit.json"), "utf8")
) as Record<string, unknown> & { connector_id: string };
const thirdSource = JSON.parse(
  readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/github.json"), "utf8")
) as Record<string, unknown> & { connector_id: string };
const FORUM_MAIN = "cin_choice_forum_main";
const FORUM_ALT = "cin_choice_forum_alt";
const CODE = "cin_choice_code";

/** Music (two accounts, from the world), a forum (two) and a code host (one), none named by the app. */
async function stageSeveral(world: World): Promise<{ deviceCode: string; requestUri: string }> {
  await registerConnector(secondSource);
  await registerConnector(thirdSource);
  for (const [id, name, manifestOfSource] of [
    [FORUM_MAIN, "Main forum name", secondSource],
    [FORUM_ALT, "Other forum name", secondSource],
    [CODE, "Code", thirdSource],
  ] as const) {
    const connectorId = canonicalConnectorKey(manifestOfSource.connector_id) ?? manifestOfSource.connector_id;
    await addAccount(id, name, OWNER, connectorId);
  }
  const detail = (sourceId: string, stream: string) => ({
    access_mode: "continuous",
    purpose_code: "https://pdpp.dev/purpose/personalization",
    source: { id: sourceId, kind: "connector" },
    streams: [{ name: stream, fields: ["*"] }],
    type: "https://pdpp.dev/data-access",
  });
  const response = await fetch(`${world.origin}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        detail(SOURCE_ID, "top_artists"),
        detail(secondSource.connector_id, "posts"),
        detail(thirdSource.connector_id, "repositories"),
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

const chooseBySource = (deviceCode: string, instanceIds: Record<string, string>) =>
  choosePendingConsentAccount(deviceCode, { instanceIds, scope: personScopeFromCheckedSubject(OWNER, "owner_session") });

const asked = async (deviceCode: string, opts: { approvedSourceIndexes?: number[]; subjectId?: string } = {}) => {
  const pending = (await getPendingConsent(deviceCode, { subjectId: OWNER, ...opts })) as View;
  return (pending.accountChoice?.questions ?? []).map((question) => [question.index, [...question.instanceIds].sort()]);
};

const reviewSources = async (deviceCode: string, approvedSourceIndexes: number[]) =>
  (await getPendingConsent(deviceCode, { subjectId: OWNER, finalizeReview: true, approvedSourceIndexes })) as View & {
    review?: { sources: { resolved_streams: { instance_ids: string[] }[] }[] } | null;
  };

const reviewedAccounts = (reviewed: Awaited<ReturnType<typeof reviewSources>>) =>
  reviewed.review?.sources.map((source) => source.resolved_streams.flatMap((stream) => stream.instance_ids));

const BOTH_QUESTIONS = [
  [0, [HOME, WORK]],
  [1, [FORUM_ALT, FORUM_MAIN]],
];

onEachBackend("several sources: one question per source that needs it, and the grants hold the chosen accounts", TWO, async (world) => {
  const { deviceCode } = await stageSeveral(world);
  assert.deepEqual(await asked(deviceCode), BOTH_QUESTIONS, "the source with one account is not asked about");

  await chooseBySource(deviceCode, { "0": HOME, "1": FORUM_ALT });
  assert.deepEqual(await asked(deviceCode), []);
  const reviewed = await reviewSources(deviceCode, [0, 1, 2]);
  assert.deepEqual(reviewedAccounts(reviewed), [[HOME], [FORUM_ALT], [CODE]]);

  await approveGrant(deviceCode, OWNER, {
    approval_review_revision: reviewed.reviewRevision,
    approvedSourceIndexes: [0, 1, 2],
  });
  const rows =
    world.backend === "postgres"
      ? (await postgresQuery<{ grant_json: unknown }>("SELECT grant_json FROM grants")).rows
      : (getDb().prepare("SELECT grant_json FROM grants").all() as { grant_json: unknown }[]);
  const granted = rows.map((row) => {
    const grant = typeof row.grant_json === "string" ? JSON.parse(row.grant_json) : row.grant_json;
    return (grant as { streams: { instance_ids: string[] }[] }).streams.flatMap((stream) => stream.instance_ids);
  });
  assert.deepEqual(granted.flat().sort(), [CODE, FORUM_ALT, HOME]);
});

onEachBackend("several sources: a new choice voids the review, and a removed account is asked about again", TWO, async (world) => {
  const { deviceCode } = await stageSeveral(world);
  await chooseBySource(deviceCode, { "0": HOME, "1": FORUM_ALT });
  const first = await reviewSources(deviceCode, [0, 1]);
  await chooseBySource(deviceCode, { "1": FORUM_MAIN });
  await assert.rejects(
    () => approveGrant(deviceCode, OWNER, { approval_review_revision: first.reviewRevision, approvedSourceIndexes: [0, 1] }),
    /review/i
  );
  const second = await reviewSources(deviceCode, [0, 1]);
  assert.deepEqual(reviewedAccounts(second), [[HOME], [FORUM_MAIN]], "the other choice is kept");

  await removeAccount(FORUM_MAIN);
  await assert.rejects(
    () => approveGrant(deviceCode, OWNER, { approval_review_revision: second.reviewRevision, approvedSourceIndexes: [0, 1] }),
    /stale|eligible|review|available/i
  );
  assert.equal(await count(world, "grants"), 0);
  assert.equal(await count(world, "tokens"), 0);
  assert.deepEqual(await asked(deviceCode), [[1, [FORUM_ALT]]], "only the source that lost its account");
});

onEachBackend("several sources: only the offered accounts, and only for the person who chose", TWO, async (world) => {
  await addAccount(THEIRS, "Someone else", "owner_other");
  await addAccount("cin_choice_theirs_2", "Someone else too", "owner_other");
  const { deviceCode } = await stageSeveral(world);
  for (const [instanceIds, refusal] of [
    [{ "0": HOME, "1": THEIRS }, /not one you can choose/],
    [{ "0": HOME, "1": WORK }, /listed/],
    [{ "2": CODE }, /listed/],
    [{ "7": HOME }, /listed/],
    [{}, /not one you can choose/],
  ] as const) {
    await assert.rejects(() => chooseBySource(deviceCode, instanceIds), refusal, JSON.stringify(instanceIds));
  }
  assert.deepEqual(await asked(deviceCode), BOTH_QUESTIONS, "a refused answer stores nothing, not even the good part");

  await chooseBySource(deviceCode, { "0": HOME, "1": FORUM_ALT });
  assert.deepEqual(await asked(deviceCode, { subjectId: "owner_other" }), [[0, [THEIRS, "cin_choice_theirs_2"]]]);
});

onEachBackend("several sources: a source the person leaves out needs no answer", TWO, async (world) => {
  const { deviceCode } = await stageSeveral(world);
  const reviewed = await reviewSources(deviceCode, [2]);
  assert.deepEqual(reviewedAccounts(reviewed), [[CODE]]);
  assert.deepEqual(await asked(deviceCode), [], "the reviewed page does not ask about what was left out");
});

onEachBackend("several sources: the page asks every question at once, with CSRF", TWO, async (world) => {
  const { requestUri } = await stageSeveral(world);
  const consentUrl = `${world.origin}/consent?request_uri=${encodeURIComponent(requestUri)}`;
  const page = await fetch(consentUrl, { headers: { cookie: world.session } });
  const question = await page.text();
  assert.equal(page.status, 200, question);
  assert.match(question, /Which Spotify account do you want to share\?/);
  assert.match(question, /Which Reddit account do you want to share\?/);
  for (const name of ["Work music", "Home music", "Main forum name", "Other forum name"]) assert.ok(question.includes(name), name);
  assert.equal(question.match(/type="radio" name="account_0"/g)?.length, 2);
  assert.equal(question.match(/type="radio" name="account_1"/g)?.length, 2);
  assert.doesNotMatch(question, /name="account_2"/);
  assert.doesNotMatch(question, /<input[^>]*name="account_\d"[^>]*\schecked/, "nothing is preselected");
  assert.doesNotMatch(question, /data-approval-action="allow"/);

  const csrf = /name="_csrf" value="([^"]+)"/.exec(question)?.[1];
  assert.ok(csrf);
  const cookie = [world.session, ...page.headers.getSetCookie().map((entry) => entry.split(";")[0])].join("; ");
  const post = (fields: Record<string, string>) =>
    fetch(`${world.origin}/consent/account`, {
      body: new URLSearchParams({ request_uri: requestUri, ...fields }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", cookie },
      method: "POST",
      redirect: "manual",
    });
  assert.equal((await post({ account_0: HOME, account_1: FORUM_ALT })).status, 403, "no CSRF token");
  assert.equal((await post({ _csrf: csrf, account_0: HOME, account_1: FORUM_ALT })).status, 303);
  const next = await (await fetch(consentUrl, { headers: { cookie } })).text();
  assert.doesNotMatch(next, /account do you want to share\?/);
  assert.match(next, /name="approved_source_indexes"/, "the usual review of the request follows");

  const form = new URLSearchParams({ request_uri: requestUri, _csrf: csrf, confirm_reviewed_decision: "1" });
  for (const index of ["0", "1", "2"]) form.append("approved_source_indexes", index);
  const review = await fetch(`${world.origin}/consent/review`, {
    body: form.toString(),
    headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", cookie },
    method: "POST",
  });
  const reviewPage = await review.text();
  assert.equal(review.status, 200, reviewPage);
  assert.ok(reviewPage.includes("Home music") && reviewPage.includes("Other forum name"), "the chosen accounts are named");
  assert.ok(!reviewPage.includes("Work music") && !reviewPage.includes("Main forum name"));
});
