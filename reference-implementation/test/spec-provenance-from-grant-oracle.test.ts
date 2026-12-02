// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Spec oracle: an id-only request for a provider-published source.
 *
 * Exercises spec-core.md (pdpp `spec/int0902-12v3-source-kind-request-field`):
 *
 *   "A selection request does not carry `source.kind`. The authorization server
 *    derives the provenance class from the declaration it accepted for
 *    `source.id`, and records it in consent evidence and any issued grant, where
 *    a client reads it back through introspection."
 *
 * Every other test that requests an accepted provider-native source sends
 * `kind: "provider_native"` explicitly. This file is the one that sends the
 * request shape the spec describes (`source: { id }`, no `kind`) for such a
 * source and checks that the server accepts it, derives `provider_native`, and
 * exposes that class through the grant and introspection. It also checks that
 * an id-only request for a source id with no accepted declaration is refused
 * instead of being given a default class.
 *
 * A real server on ephemeral ports with in-memory SQLite; no mocks of the server
 * under test.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { seedPreRegisteredClients } from "../server/auth.ts";
import { startServer } from "../server/index.ts";
import { basicIntrospectionAuthorization } from "../server/introspection-http.ts";
import { createSqliteAcceptedSourceDeclarationRevisionStore } from "../server/source-declaration-trust/revision-store.ts";
import { retrieveAndAcceptProviderNativeDeclaration } from "../server/source-declaration-trust/service.ts";
import {
  TEST_INTROSPECTION_SERVER_OPTS,
  TEST_RS_INTROSPECTION_CREDENTIALS,
} from "./helpers/introspection-test-credentials.ts";
import Database from "./helpers/sqlite-driver.ts";

const NATIVE_POINTER = "https://declarations.example.test/northstar/current.json";
const NATIVE_AUTHORITY = "metadata:https://northstar.example/pdpp";
const CLIENT_ID = "provenance_oracle_client";
const UNKNOWN_SOURCE_RE = /Unknown source/;
const INTROSPECTION_AUTHORIZATION = basicIntrospectionAuthorization(TEST_RS_INTROSPECTION_CREDENTIALS);

// `startServer`'s inferred server type resolves to an http2-shaped overload, but
// at runtime these are plain node:http servers, so `closeAllConnections` and the
// single-argument `close` callback exist.
type TestServer = Awaited<ReturnType<typeof startServer>> & {
  asServer: {
    close: (cb: (err?: Error) => void) => void;
    closeAllConnections: () => void;
  };
  rsServer: {
    close: (cb: (err?: Error) => void) => void;
    closeAllConnections: () => void;
  };
};

interface JsonResult {
  body: Record<string, unknown>;
  status: number;
}

interface ValidatedTestDeclaration extends Record<string, unknown> {
  declaration_version: string;
  source: { id: string; kind: string };
}

interface IntrospectedDetail {
  source?: { id?: string; kind?: string };
}

async function closeServer(server: TestServer): Promise<void> {
  server.asServer.closeAllConnections();
  server.rsServer.closeAllConnections();
  await Promise.allSettled([
    new Promise<void>((r) => server.asServer.close(() => r())),
    new Promise<void>((r) => server.rsServer.close(() => r())),
  ]);
}

async function jsonPost(url: string, body: unknown, headers: Record<string, string> = {}): Promise<JsonResult> {
  const response = await fetch(url, {
    body: JSON.stringify(body),
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...headers,
    },
    method: "POST",
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON body: keep it verbatim so assertion messages stay readable.
  }
  return { body: (parsed ?? {}) as Record<string, unknown>, status: response.status };
}

function streamBody(value: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(value));
      controller.close();
    },
  });
}

function readManifest(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`../fixtures/seed-manifests/${name}`, import.meta.url), "utf8")) as Record<
    string,
    unknown
  >;
}

async function seedClient(): Promise<void> {
  await seedPreRegisteredClients([
    {
      client_id: CLIENT_ID,
      client_name: "Provenance oracle",
      registration_mode: "pre_registered_public",
    },
  ]);
}

/** PAR request whose `source` is `{ id }` with no `kind` key at all. */
function idOnlyParRequest(asUrl: string, sourceId: string, purposeCode: string, streamName: string): Promise<JsonResult> {
  return jsonPost(`${asUrl}/oauth/par`, {
    authorization_details: [
      {
        access_mode: "continuous",
        purpose_code: purposeCode,
        purpose_description: "Provenance-from-grant oracle",
        source: { id: sourceId },
        streams: [{ name: streamName }],
        type: "https://pdpp.dev/data-access",
      },
    ],
    client_id: CLIENT_ID,
  });
}

test("provenance oracle: a provider-native grant carries derived provenance from an id-only request", async () => {
  const revisionDatabase = new Database(":memory:");
  const revisionStore = createSqliteAcceptedSourceDeclarationRevisionStore(revisionDatabase);
  const nativeManifest = readManifest("northstar-hr.json");
  const declaration = structuredClone(nativeManifest.source_declaration) as ValidatedTestDeclaration;
  declaration.declaration_version = "provenance-oracle:northstar:a";
  const sourceId = declaration.source.id;

  const accepted = await retrieveAndAcceptProviderNativeDeclaration(
    { acceptedPointer: NATIVE_POINTER, authorityBinding: NATIVE_AUTHORITY, expectedSourceId: sourceId },
    {
      fetch: () => Promise.resolve({ body: streamBody(JSON.stringify(declaration)), status: 200 }),
      resolveDns: () => Promise.resolve(["203.0.113.4"]),
      revisionStore,
      validateAddress: () => Promise.resolve(true),
      validateDeclaration: (value: unknown) => ({ declaration: value as typeof declaration, ok: true as const }),
    },
    { maxAddresses: 4, maxBytes: 65_536, maxRedirects: 1, timeoutMs: 1000 }
  );
  assert.equal(accepted.ok, true, "the provider-native declaration is accepted before any request");
  if (!accepted.ok) {
    assert.fail("provider-native declaration was not accepted");
  }

  const server = (await startServer({
    acceptedProviderNativeRevision: {
      acceptedRevisionReference: accepted.acceptedRevisionReference,
      revisionStore,
      sourceId,
    },
    asPort: 0,
    dbPath: ":memory:",
    nativeManifest: { ...nativeManifest, source_declaration: declaration },
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  })) as TestServer;
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await seedClient();

    const par = await idOnlyParRequest(
      asUrl,
      sourceId,
      "https://pdpp.dev/purpose/financial_planning",
      "pay_statements"
    );
    assert.equal(par.status, 201, `PAR must accept an id-only source binding: ${JSON.stringify(par.body)}`);

    const review = await jsonPost(`${asUrl}/consent/review`, {
      request_uri: par.body.request_uri,
      subject_id: "owner_local",
    });
    assert.equal(review.status, 200, `consent review: ${JSON.stringify(review.body)}`);

    const approved = await jsonPost(`${asUrl}/consent/approve`, {
      approval_review_revision: review.body.approval_review_revision,
      request_uri: par.body.request_uri,
    });
    assert.equal(approved.status, 200, `consent approve: ${JSON.stringify(approved.body)}`);

    // The class the AS derived is the one it accepted for this source id, not
    // the `"connector"` fallback the derivation chain ends in.
    assert.deepEqual(
      (approved.body.grant as Record<string, unknown>).source,
      { id: sourceId, kind: "provider_native" },
      "issued grant records the derived provider-native provenance"
    );

    const introspection = await jsonPost(
      `${asUrl}/introspect`,
      { token: approved.body.token },
      { Authorization: INTROSPECTION_AUTHORIZATION }
    );
    assert.equal(introspection.status, 200, "introspection succeeds");
    assert.equal(introspection.body.active, true, "issued token is active");

    const details = introspection.body.authorization_details as IntrospectedDetail[] | undefined;
    assert.equal(details?.length, 1, "introspection projects one authorization detail");
    assert.equal(details?.[0]?.source?.kind, "provider_native", "authorization_details carries the derived provenance");
    assert.equal(details?.[0]?.source?.id, sourceId, "authorization_details carries the requested source id");
  } finally {
    await closeServer(server);
    revisionDatabase.close();
  }
});

test("provenance oracle: an unresolvable source id is refused rather than defaulted to connector", async () => {
  const server = (await startServer({
    asPort: 0,
    dbPath: ":memory:",
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  })) as TestServer;
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await seedClient();

    // No declaration was ever accepted for this id, so there is no provenance to
    // derive. Defaulting to `connector` would record a class the AS never accepted.
    const par = await idOnlyParRequest(
      asUrl,
      "https://unknown.example/never-declared",
      "https://pdpp.dev/purpose/personalization",
      "top_artists"
    );
    assert.equal(par.status, 400, `an undeclared source must not yield a grant: ${JSON.stringify(par.body)}`);
    const error = par.body.error as { message?: string } | undefined;
    assert.match(String(error?.message ?? ""), UNKNOWN_SOURCE_RE, "the refusal names the unresolvable source");
  } finally {
    await closeServer(server);
  }
});
