// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A date the owner picks in the hosted-MCP consent picker becomes a bound of
 * the field's own type: a full-date on a `date` field, an instant on a
 * `date-time` field. Core forbids converting one into the other, so the picker
 * has to look at the declared format before it builds the bound.
 *
 * The fixtures are real shipped manifests (Amazon `orders.order_date` is a
 * `date` field; ChatGPT `messages` is a `date-time` field). Steam's
 * `owned_games.rtime_last_played` is a real integer field; released manifests
 * no longer use it as the time field, so the refusal case points at it again.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";
import {
  buildHostedMcpPickerForm,
  closeServer,
  exchangePackageCode,
  fetchJson,
  pkceChallenge,
  registerAuthCodeClient,
  seedDefaultHostedInstance,
  startOpenTestServer,
  type ConnectorManifest,
} from "./hosted-mcp-oauth.fixture.ts";

import { resolveCoreSelection } from "../server/core-source-authorization.ts";
import { computeHostedMcpDecisionDigest } from "../server/hosted-mcp-decision-digest.ts";
import {
  parseSubmittedStreamScopes,
  resolveStreamScopeCapability,
  resolveStreamScopeSelection,
  scopeSinceInputName,
  scopeUntilInputName,
  type StreamScopeSelection,
} from "../server/hosted-mcp-stream-scope.ts";
import { buildHostedMcpAuthorizationDetailForConnector } from "../server/routes/as-consent-ui-helpers.ts";
import { sourceDeclarationFromLegacyConnectorManifest } from "../server/source-declaration-legacy-collection.ts";

type ManifestStream = Record<string, unknown> & { name: string };

function shipped(file: string, connectorId: string) {
  const entry = readShippedManifests().find((candidate) => candidate.file === file);
  assert.ok(entry, `expected the shipped ${file}`);
  const manifest = entry.manifest as { streams: ManifestStream[] };
  const declaration = sourceDeclarationFromLegacyConnectorManifest(manifest as never, {
    connectorImplementationId: connectorId,
    declarationVersion: "1",
    publisherId: "https://registry.pdpp.dev",
    sourceId: connectorId,
  });
  const stream = (name: string) => {
    const found = manifest.streams.find((candidate) => candidate.name === name);
    assert.ok(found, `expected ${file} to declare ${name}`);
    return found;
  };
  return { declaration, stream };
}

/** The path a picked date takes: picker validation, detail builder, resolver. */
function pick(
  source: ReturnType<typeof shipped>,
  connectorId: string,
  streamName: string,
  since: string,
  until: string
) {
  const sourceKey = JSON.stringify([connectorId, ""]);
  const body = {
    [scopeSinceInputName(sourceKey, streamName)]: since,
    [scopeUntilInputName(sourceKey, streamName)]: until,
  };
  const entry = parseSubmittedStreamScopes(body, sourceKey).get(streamName);
  assert.ok(entry);
  const resolved = resolveStreamScopeSelection(source.stream(streamName) as never, entry);
  const scopes = new Map<string, StreamScopeSelection>();
  if ("selection" in resolved) {
    scopes.set(streamName, resolved.selection);
  }
  return { resolved, scopes };
}

const AMAZON = "https://registry.pdpp.dev/connectors/amazon";
const CHATGPT = "https://registry.pdpp.dev/connectors/chatgpt";
const STEAM = "https://registry.pdpp.dev/connectors/steam";

test("a day picked on a date field becomes full-dates and resolves", () => {
  const source = shipped("amazon.json", AMAZON);
  const { resolved, scopes } = pick(source, AMAZON, "orders", "2026-03-01", "2026-03-03");
  assert.ok("selection" in resolved, JSON.stringify(resolved));
  // `until` is exclusive, so the last picked day is the one before the bound.
  assert.deepEqual(resolved.selection.timeRange, { since: "2026-03-01", until: "2026-03-04" });
  const detail = buildHostedMcpAuthorizationDetailForConnector(
    AMAZON,
    ["orders"],
    "continuous",
    null,
    { id: AMAZON, kind: "connector" },
    scopes
  );
  const [issued] = resolveCoreSelection({ streams: detail.streams }, source.declaration);
  assert.deepEqual(issued?.time_constraint, {
    field: "order_date",
    since: "2026-03-01",
    type: "date",
    until: "2026-03-04",
  });
});

test("a plain-date decision matches the picker digest without advancing the exclusive end twice", () => {
  const source = shipped("amazon.json", AMAZON);
  const { resolved } = pick(source, AMAZON, "orders", "2026-03-01", "2026-03-03");
  assert.ok("selection" in resolved);
  const decision = (timeRange: StreamScopeSelection["timeRange"]) => ({
    accessMode: "continuous",
    clientId: "app",
    sources: [{ sourceKey: AMAZON, streams: [{ name: "orders", timeRange }] }],
  });
  const consoleDigest = computeHostedMcpDecisionDigest(decision({ since: "2026-03-01", until: "2026-03-03" }));
  const hostedDigest = computeHostedMcpDecisionDigest(
    decision({ since: "2026-03-01T00:00:00.000Z", until: "2026-03-04T00:00:00.000Z" })
  );
  assert.equal(hostedDigest, consoleDigest);
  assert.equal(computeHostedMcpDecisionDigest(decision(resolved.selection.timeRange), "resolved"), consoleDigest);
  assert.notEqual(
    computeHostedMcpDecisionDigest(decision({ since: "2026-03-01", until: "2026-03-05" }), "resolved"),
    consoleDigest
  );
});

test("the server accepts the reviewed Through date and refuses a changed date", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const shippedAmazon = readShippedManifests().find((entry) => entry.file === "amazon.json");
    assert.ok(shippedAmazon);
    const manifest = { ...(shippedAmazon.manifest as ConnectorManifest), connector_id: "amazon" };
    const registered = await fetchJson(`${asUrl}/connectors`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(manifest),
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const connectionId = await seedDefaultHostedInstance(manifest);
    const client = await registerAuthCodeClient(asUrl);
    const sourceKey = JSON.stringify([manifest.connector_id, connectionId]);
    for (const [through, expectedStatus] of [["2026-03-04", 400], ["2026-03-03", 302]] as const) {
      const params = buildHostedMcpPickerForm({
        client,
        challenge: pkceChallenge(randomBytes(32).toString("base64url")),
        sourceSelections: [{ connectionId, connectorId: manifest.connector_id, streamNames: ["orders"] }],
        state: `through-${through}`,
      });
      params.set(scopeUntilInputName(sourceKey, "orders"), through);
      params.set("decision_digest", computeHostedMcpDecisionDigest({
        accessMode: "continuous",
        clientId: client.client_id,
        grantExpiry: "",
        sources: [{ sourceKey, streams: [{ name: "orders", timeRange: { until: "2026-03-03" } }] }],
      }));
      const approval = await exchangePackageCode({ asUrl, client, params });
      const body = await approval.text();
      assert.equal(approval.status, expectedStatus, expectedStatus === 302 ? body.slice(0, 200) : "a changed Through date must not mint");
    }
  } finally {
    await closeServer(server);
  }
});

test("one picked day on a date field still covers that day", () => {
  const source = shipped("amazon.json", AMAZON);
  const { resolved } = pick(source, AMAZON, "orders", "2026-03-01", "2026-03-01");
  assert.ok("selection" in resolved);
  assert.deepEqual(resolved.selection.timeRange, { since: "2026-03-01", until: "2026-03-02" });
});

test("a day picked on a date-time field stays an instant", () => {
  const source = shipped("chatgpt.json", CHATGPT);
  const { resolved, scopes } = pick(source, CHATGPT, "messages", "2026-03-01", "2026-03-03");
  assert.ok("selection" in resolved);
  assert.deepEqual(resolved.selection.timeRange, {
    since: "2026-03-01T00:00:00.000Z",
    until: "2026-03-04T00:00:00.000Z",
  });
  const detail = buildHostedMcpAuthorizationDetailForConnector(
    CHATGPT,
    ["messages"],
    "continuous",
    null,
    { id: CHATGPT, kind: "connector" },
    scopes
  );
  const [issued] = resolveCoreSelection({ streams: detail.streams }, source.declaration);
  assert.equal(issued?.time_constraint?.since, "2026-03-01T00:00:00.000Z");
});

test("a stream whose time field is neither a date nor a date-time cannot be limited by date", () => {
  const source = shipped("steam.json", STEAM);
  const epochStream = { ...source.stream("owned_games"), consent_time_field: "rtime_last_played" };
  const resolved = resolveStreamScopeSelection(epochStream as never, { since: "2026-03-01", until: "2026-03-03" });
  assert.ok("error" in resolved, "the picker refuses a date limit on an epoch-seconds field");
  assert.equal(resolveStreamScopeCapability(epochStream).timeField, null);
  // The released Steam manifest dates a game by the RFC 3339 field instead, so it can be limited.
  assert.equal(resolveStreamScopeCapability(source.stream("owned_games")).timeField, "last_played_at");
});

test("the resolver refuses a time field whose format is missing, unknown, or not a time", () => {
  const source = shipped("amazon.json", AMAZON);
  for (const field of [undefined, { type: "string" }, { format: "time", type: "string" }, { format: "uri", type: "string" }]) {
    const declaration = structuredClone(source.declaration) as typeof source.declaration;
    const stream = declaration.streams.find((candidate) => candidate.name === "orders");
    assert.ok(stream?.consent_time_field);
    const properties = stream.schema.properties as Record<string, unknown>;
    if (field === undefined) {
      delete properties[stream.consent_time_field];
    } else {
      properties[stream.consent_time_field] = field;
    }
    for (const bound of ["2026-03-01", "2026-03-01T00:00:00Z"]) {
      // Declaration validation (its range filters) already refuses such a time field, before the bound check runs;
      // the bound check also fails closed on its own. Either way nothing is issued.
      assert.throws(
        () => resolveCoreSelection({ streams: [{ fields: ["*"], name: "orders", time_range: { since: bound } }] }, declaration),
        Error,
        `${JSON.stringify(field)} ${bound}`
      );
    }
  }
});
