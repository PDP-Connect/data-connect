// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The approval chooser and an archived entry (records saved from a data source that was removed). The chooser lists
 * one only when it holds records, under its own sentence. Choosing it grants its records; not choosing it withholds
 * them. Both are judged by what the server returns to the app's token, never by the grant's shape alone.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { ARCHIVED_SOURCE_SENTENCE } from "@pdpp/display";
import { getDb } from "../server/db.ts";
import { settleBeforeFirstMember } from "../server/people-upgrade.ts";
import { isGrantableArchivedEntry } from "../server/recovered-fragment.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { reconcilePersonalRetainedSize } from "../server/retained-size-read-model.ts";
import { bindHostedMcpConsentChallenge } from "./helpers/hosted-mcp-consent-challenge.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import {
  buildHostedMcpPickerForm,
  closeServer,
  defaultHostedInstanceId,
  exchangePackageCode,
  fetchJson,
  fetchPickerConsentModel,
  fetchPickerConsentModelFor,
  issueOwnerToken,
  mustExist,
  pkceChallenge,
  postMcpJson,
  type RegisteredClient,
  registerAuthCodeClient,
  registerAuthorizedSpotify,
  releasePostgresTestDatabase,
  startOpenTestServer,
} from "./hosted-mcp-oauth.fixture.ts";

// Each record holds a word the search asks for and a second word no request sends: an answer that holds the second
// word returned the record (a server may repeat the question in its answer).
const LIVE = { mark: `zqlive${randomBytes(4).toString("hex")}`, secret: `zqsecretlive${randomBytes(4).toString("hex")}` };
const ARCHIVED = { mark: `zqarchived${randomBytes(4).toString("hex")}`, secret: `zqsecretarchived${randomBytes(4).toString("hex")}` };
const ARCHIVED_ID = "cin_archived_spotify";
const EMPTY_ARCHIVED_ID = "cin_archived_empty";

async function ingest(rsUrl: string, ownerToken: string, connectorId: string, connectorInstanceId: string, record: typeof LIVE) {
  const name = `${record.mark} ${record.secret}`;
  const { status } = await fetchJson(
    `${rsUrl}/v1/ingest/top_artists?connector_id=${encodeURIComponent(connectorId)}&connector_instance_id=${connectorInstanceId}`,
    {
      body: `${JSON.stringify({ data: { id: `artist_${record.mark}`, name }, key: `artist_${record.mark}` })}\n`,
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/x-ndjson" },
      method: "POST",
    },
  );
  assert.equal(status, 200);
}

/** One statement on whichever store the server runs on; `?` placeholders. */
async function write(statement: string, params: readonly unknown[] = []): Promise<void> {
  if (isPostgresStorageBackend()) {
    let n = 0;
    await postgresQuery(statement.replace(/\?/gu, () => `$${++n}`), [...params]);
  } else {
    getDb().prepare(statement).run(...params);
  }
}

/** What the before-invite check writes for a removed data source: a paused row, the recovered-fragment binding. */
async function makeArchived(connectorInstanceId: string) {
  await write(
    `UPDATE connector_instances SET status = 'paused', source_binding_key = ?, source_binding_json = ? WHERE connector_instance_id = ?`,
    [`removed:${connectorInstanceId}`, JSON.stringify({ kind: "historical_archive", recovery_reason: "connection_metadata_missing" }), connectorInstanceId],
  );
}

/** Every case runs on SQLite, and on PostgreSQL when a test database is configured. */
function onBothStores(name: string, body: (postgresUrl?: string) => Promise<void>) {
  test(`${name} (SQLite)`, () => body());
  test(`${name} (PostgreSQL)`, { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, () => body(configuredPostgresTestUrl));
}

async function stop(server: Awaited<ReturnType<typeof startOpenTestServer>>, postgresUrl?: string) {
  await closeServer(server);
  if (postgresUrl) await releasePostgresTestDatabase();
}

/**
 * Approve `client` for one chosen row of the chooser, then read top_artists as the app does, with the token it receives:
 * the assistant's records and search tools (a package token reads through MCP, never a Core endpoint).
 */
async function readAfterChoosing(asUrl: string, rsUrl: string, client: RegisteredClient, connectorId: string, connectionId: string): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const params = buildHostedMcpPickerForm({
    challenge: pkceChallenge(verifier),
    client,
    sourceSelections: [{ connectionId, connectorId, streamNames: ["top_artists"] }],
    state: `choose-${connectionId}`,
  });
  const approve = await exchangePackageCode({ asUrl, client, params });
  assert.equal(approve.status, 302, await approve.clone().text());
  const code = mustExist(new URL(mustExist(approve.headers.get("location"), "Location")).searchParams.get("code"), "code");
  const token = await fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: "https://client.example/callback",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(token.status, 200, JSON.stringify(token.body));
  const accessToken = String(token.body.access_token);
  const texts: string[] = [];
  for (const params of [
    { arguments: { limit: 50, stream: "top_artists" }, name: "query_records" },
    { arguments: { q: LIVE.mark }, name: "search" },
    { arguments: { q: ARCHIVED.mark }, name: "search" },
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: two reads, judged together.
    const read = await postMcpJson(rsUrl, accessToken, { id: texts.length + 1, jsonrpc: "2.0", method: "tools/call", params });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    texts.push(JSON.stringify(read.body));
  }
  return texts.join("\n");
}

/**
 * Choose one row on the page without script (the two-step path) and return the final confirmation it shows before
 * anything is issued.
 */
async function confirmationAfterChoosing(asUrl: string, client: RegisteredClient, connectorId: string, connectionId: string): Promise<string> {
  const params = buildHostedMcpPickerForm({
    challenge: pkceChallenge(randomBytes(32).toString("base64url")),
    client,
    sourceSelections: [{ connectionId, connectorId, streamNames: ["top_artists"] }],
    state: `confirm-${connectionId}`,
  });
  await bindHostedMcpConsentChallenge(asUrl, params);
  const challenge = mustExist(params.get("consent_challenge"), "challenge");
  const model = await fetchPickerConsentModel(asUrl, challenge);
  // Read the whole page: a body left unread can trip an assertion inside Node 24's fetch when the server closes.
  const native = await fetch(`${asUrl}/oauth/authorize/mcp-package?consent_challenge=${encodeURIComponent(challenge)}&native=1`);
  assert.equal(native.status, 200, await native.text());
  params.delete("decision_digest");
  params.set("decision", "allow");
  params.set("review_digest", model.reviewDigest);
  params.set("confirm_reviewed_decision", "1");
  const review = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
    body: params.toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
    redirect: "manual",
  });
  const page = await review.text();
  assert.equal(review.status, 200, page);
  return page;
}

onBothStores("the chooser lists an archived entry that holds records; choosing it grants them and not choosing it withholds them", async (postgresUrl) => {
  const server = await startOpenTestServer(postgresUrl);
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const connectorId = spotify.connector_id;
    const liveId = defaultHostedInstanceId(connectorId);
    const ownerToken = await issueOwnerToken(asUrl);
    const now = new Date().toISOString();
    for (const id of [ARCHIVED_ID, EMPTY_ARCHIVED_ID]) {
      await createRequestConnectorInstanceStore().upsert({
        connectorId,
        connectorInstanceId: id,
        createdAt: now,
        displayName: connectorId,
        ownerSubjectId: "owner_local",
        sourceBinding: { fixture: id },
        sourceBindingKey: id,
        sourceKind: "account",
        status: "active",
        updatedAt: now,
      });
    }
    await ingest(rsUrl, ownerToken, connectorId, liveId, LIVE);
    await ingest(rsUrl, ownerToken, connectorId, ARCHIVED_ID, ARCHIVED);
    await makeArchived(ARCHIVED_ID);
    await makeArchived(EMPTY_ARCHIVED_ID);

    const client = await registerAuthCodeClient(asUrl);
    const model = await fetchPickerConsentModelFor({ asUrl, clientId: client.client_id });
    const rows = model.sources.filter((row) => row.connectorId === connectorId);
    const archivedRow = rows.find((row) => row.connectionId === ARCHIVED_ID);
    assert.ok(archivedRow, `the chooser lists the archived entry that holds records (rows: ${JSON.stringify(rows.map((row) => row.connectionId))})`);
    assert.ok(String(archivedRow.archiveNote).startsWith(ARCHIVED_SOURCE_SENTENCE), "under the same sentence as Data sources");
    assert.deepEqual(archivedRow.streams.map((stream) => stream.name), ["top_artists"], "an archived entry offers only the types it holds records of");
    assert.equal(rows.some((row) => row.connectionId === EMPTY_ARCHIVED_ID), false, "an archived entry with no records is not listed");
    assert.ok(rows.some((row) => row.connectionId === liveId), "the live data source is still listed");

    const chosen = await readAfterChoosing(asUrl, rsUrl, client, connectorId, ARCHIVED_ID);
    assert.match(chosen, new RegExp(ARCHIVED.secret), "choosing the archived entry grants its records");
    assert.doesNotMatch(chosen, new RegExp(LIVE.secret), "and nothing it did not choose");

    const notChosen = await readAfterChoosing(asUrl, rsUrl, client, connectorId, liveId);
    assert.match(notChosen, new RegExp(LIVE.secret), "choosing the live data source grants its records");
    assert.doesNotMatch(notChosen, new RegExp(ARCHIVED.secret), "not choosing the archived entry withholds its records");
  } finally {
    await stop(server, postgresUrl);
  }
});

onBothStores("a submitted choice of another person's or a non-archived paused data source is still refused", async (postgresUrl) => {
  const server = await startOpenTestServer(postgresUrl);
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const connectorId = spotify.connector_id;
    const now = new Date().toISOString();
    const rows = [
      { id: "cin_someone_elses_archive", owner: "owner_other", status: "active" },
      { id: "cin_paused_live", owner: "owner_local", status: "active" },
    ];
    for (const row of rows) {
      await createRequestConnectorInstanceStore().upsert({
        connectorId,
        connectorInstanceId: row.id,
        createdAt: now,
        displayName: connectorId,
        ownerSubjectId: row.owner,
        sourceBinding: { fixture: row.id },
        sourceBindingKey: row.id,
        sourceKind: "account",
        status: row.status,
        updatedAt: now,
      });
    }
    await makeArchived("cin_someone_elses_archive");
    await write("UPDATE connector_instances SET status = 'paused' WHERE connector_instance_id = ?", ["cin_paused_live"]);

    const client = await registerAuthCodeClient(asUrl);
    for (const connectionId of ["cin_someone_elses_archive", "cin_paused_live"]) {
      const params = buildHostedMcpPickerForm({
        challenge: pkceChallenge(randomBytes(32).toString("base64url")),
        client,
        sourceSelections: [{ connectionId, connectorId, streamNames: ["top_artists"] }],
        state: `refuse-${connectionId}`,
      });
      const response = await exchangePackageCode({ asUrl, client, params });
      assert.notEqual(response.status, 302, `${connectionId} is not grantable`);
    }
  } finally {
    await stop(server, postgresUrl);
  }
});

onBothStores("after recovery, all archived entries with saved records are offered even when their captions are identical", async (postgresUrl) => {
  const server = await startOpenTestServer(postgresUrl);
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const connectorId = spotify.connector_id;
    const liveId = defaultHostedInstanceId(connectorId);
    const ownerToken = await issueOwnerToken(asUrl);
    const now = new Date().toISOString();
    const twins = ["cin_removed_first", "cin_removed_second"];
    const different = "cin_removed_with_tracks";
    for (const id of [...twins, different]) {
      await createRequestConnectorInstanceStore().upsert({
        connectorId,
        connectorInstanceId: id,
        createdAt: now,
        displayName: connectorId,
        ownerSubjectId: "owner_local",
        sourceBinding: { fixture: id },
        sourceBindingKey: id,
        sourceKind: "account",
        status: "active",
        updatedAt: now,
      });
      await ingest(rsUrl, ownerToken, connectorId, id, { mark: `${ARCHIVED.mark}${id}`, secret: `${ARCHIVED.secret}${id}` });
    }
    await ingest(rsUrl, ownerToken, connectorId, liveId, LIVE);
    // The third also kept a second record, of another kind: two records where the twins hold one each. The kind itself
    // tells nothing apart (the Console does not show it); the count does.
    const track = await fetchJson(
      `${rsUrl}/v1/ingest/saved_tracks?connector_id=${encodeURIComponent(connectorId)}&connector_instance_id=${different}`,
      {
        body: `${JSON.stringify({ data: { id: "track_kept", name: "A track" }, key: "track_kept" })}\n`,
        headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/x-ndjson" },
        method: "POST",
      },
    );
    assert.equal(track.status, 200);
    // The three data source rows are lost with their records kept; recovery, before the first person joins, gives each
    // back as an archived entry. The test server's owner is its one person, an admin.
    await write(`DELETE FROM connector_instances WHERE connector_instance_id IN (?, ?, ?)`, [...twins, different]);
    await settleBeforeFirstMember(createPeopleStore());
    for (const id of [...twins, different]) {
      const entry = await createRequestConnectorInstanceStore().get(id);
      assert.ok(entry?.ownerSubjectId === "owner_local" && isGrantableArchivedEntry(entry, connectorId), `recovery gave ${id} back as the owner's archived entry`);
    }

    // The stored figures the chooser reads each entry's count and days from.
    await reconcilePersonalRetainedSize(personScopeFromCheckedSubject("owner_local", "owner_session"));

    const client = await registerAuthCodeClient(asUrl);
    const rows = (await fetchPickerConsentModelFor({ asUrl, clientId: client.client_id })).sources.filter((row) => row.connectorId === connectorId);
    const offered = rows.map((row) => String(row.connectionId));
    assert.ok(offered.includes(liveId), "the live data source is still offered");
    assert.deepEqual(offered.filter((id) => [...twins, different].includes(id)).sort(), [...twins, different].sort());
    const [firstTwin, secondTwin] = twins.map((id) => mustExist(rows.find((row) => row.connectionId === id), id));
    assert.ok(firstTwin && secondTwin);
    assert.deepEqual([firstTwin.name, firstTwin.account], [secondTwin.name, secondTwin.account]);
    assert.match(String(secondTwin.archiveNote), /^Saved from a data source that was removed\. 1 record, saved /u);
    const told = rows.find((row) => row.connectionId === different);
    assert.equal(told?.name, "Spotify", "named by its service; it had no account");
    assert.match(String(told?.archiveNote), /^Saved from a data source that was removed\. 2 records, saved [A-Z][a-z]{2}\u00a0\d{1,2}(,\u00a0\d{4})?\.$/u, "its line says what it saved and when");

    // The final confirmation of the page without script names the chosen entry as the chooser did, with its line under
    // it, so two archived entries of one service never look the same on the last step.
    const confirmation = await confirmationAfterChoosing(asUrl, client, connectorId, different);
    assert.ok(
      confirmation.includes(`<bdi data-approval-reviewed-source-name>Spotify</bdi><span class="hosted-ui-consent-account"><bdi>${told?.archiveNote}</bdi></span>`),
      `the confirmation shows the entry's name with its line under it (page: ${confirmation.slice(confirmation.indexOf("hosted-ui-consent-kinds"), confirmation.indexOf("hosted-ui-consent-kinds") + 900)})`,
    );
  } finally {
    await stop(server, postgresUrl);
  }
});
