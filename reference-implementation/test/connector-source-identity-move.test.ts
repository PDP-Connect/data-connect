// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Retiring a server-generated connector identity during verified installation.
 *
 * Only the exact `/connectors/<key>` source URI can move, and only when the installer verifies the
 * new declaration. Document provenance never decides eligibility. Grants, package members,
 * pairwise handles, and webhook deduplication rows move together; other source changes remain refused.
 *
 * Runs on SQLite, and on PostgreSQL 18 when PDPP_TEST_POSTGRES_URL is set.
 */

import { accessTokenIdOf } from "../lib/access-token-id.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getConnectorManifest, introspect, registerConnector } from "../server/auth.ts";
import {
  type ConnectorCatalogEntry,
  createConnectorInstallService,
  createFileConnectorInstallStore,
} from "../server/connector-install/index.ts";
import { completeConnectorActivation, getConnectorActivation, listRunnableConnectorActivations } from "../server/connector-install/activation-authority.ts";
import { SOURCE_IDENTITY_COLLISION, SOURCE_IDENTITY_REFUSED } from "../server/connector-install/source-identity-refusal.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { validateConnectorManifest } from "../server/connector-manifest-validation.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { bootstrapPostgresSchema, closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { queryRecords } from "../server/records.ts";
import { rewriteRetiredSourceFieldActivation } from "../server/retired-source-field-migration.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import {
  COLLECTION_PROFILE_URI,
  snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest,
} from "../server/source-declaration-legacy-collection.ts";
import { readCollectionProfileFixture } from "./helpers/installed-collection-profiles.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const KEY = "chatgpt";
const READ_STREAM = "user";
const LEGACY_SOURCE = `https://registry.pdpp.dev/connectors/${KEY}`;
const DECLARED_SOURCE = `https://registry.pdpp.dev/sources/${KEY}`;
const OTHER_SOURCE = "https://sources.example/other/identity-move";
const UNRELATED_SOURCE = "https://registry.pdpp.dev/connectors/github";
const LEGACY_PUBLISHER = "https://pdpp.dev/reference-implementation";
const CONFIG_DIGEST = `sha256:${"e".repeat(64)}`;
// The retained identity is still the server's old synthetic projection and no verified move applied.
const ALREADY_BOUND_LEGACY = { code: SOURCE_IDENTITY_REFUSED, message: /already bound to source/ };
// The retained identity is a current one (declared, or moved by a verified install): not an older setup.
const ALREADY_BOUND_CURRENT = { code: SOURCE_IDENTITY_COLLISION, message: /already bound to source/ };
const SHARED = { code: SOURCE_IDENTITY_COLLISION, message: /also retains/ };
const HANDLE_TAKEN = { code: SOURCE_IDENTITY_COLLISION, message: /pairwise handle is already issued/ };
const WEBHOOK_TAKEN = { code: SOURCE_IDENTITY_COLLISION, message: /webhook event or run receipt already exists/ };
const PROFILE_KEY_MISMATCH = /Connector profile identity does not match the catalog target/;

test("connector manifests no longer advertise the retired legacy source identity field", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../runtime/connector-manifest.schema.json", import.meta.url), "utf8")
  ) as { properties?: Record<string, unknown> };
  assert.equal("legacy_source_ids" in (schema.properties ?? {}), false);
});

test("new manifests reject the retired legacy source identities field", () => {
  assert.throws(() => validateConnectorManifest({ ...profileFor("1.0.0"), legacy_source_ids: [] }), /legacy_source_ids is retired/);
});

type Backend = "sqlite" | "postgres";

function profileFor(version: string, manifestUri = LEGACY_SOURCE): Record<string, unknown> {
  return {
    ...readCollectionProfileFixture("github"),
    connector_id: KEY,
    connector_key: KEY,
    manifest_uri: manifestUri,
    version,
  };
}

function declarationFor(profile: Record<string, unknown>, sourceId: string) {
  return snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest(profile, {
    connectorImplementationId: `https://implementations.example/connectors/${KEY}`,
    publisherId: "https://publishers.example/identity-move",
    sourceId,
  });
}

interface Version {
  readonly entry: ConnectorCatalogEntry;
  readonly profileBytes: string;
  readonly sidecar: string;
}

function versionWith(version: string, sourceId: string, manifestUri?: string): Version {
  const profile = profileFor(version, manifestUri);
  const profileBytes = JSON.stringify(profile, null, 2);
  return {
    entry: {
      config_digest: CONFIG_DIGEST,
      connector_id: KEY,
      connector_key: KEY,
      digest: `sha256:${createHash("sha256").update(profileBytes).digest("hex")}`,
      tier: "supported",
      version,
    },
    profileBytes,
    sidecar: JSON.stringify(declarationFor(profile, sourceId), null, 2),
  };
}

function serviceFor(dataDir: string, versions: readonly Version[]) {
  const store = createFileConnectorInstallStore(dataDir);
  const service = createConnectorInstallService({
    catalogLoader: async () => versions.map((version) => version.entry),
    dataDir,
    installArtifact: (root, entry) => {
      const version = versions.find((candidate) => candidate.entry.digest === entry.digest);
      if (!version) {
        throw new Error("no fixture version for the requested digest");
      }
      mkdirSync(join(root, "profile"), { recursive: true });
      mkdirSync(join(root, "dist"), { recursive: true });
      writeFileSync(join(root, "profile", "collection-profile.json"), version.profileBytes);
      writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
      writeFileSync(join(root, "provenance.json"), "{}\n");
      writeFileSync(join(root, "source-declaration.json"), version.sidecar);
    },
    registerManifest: (manifest, provenance) =>
      installedConnectorManifestRegistration.registerManifest(manifest, provenance),
    repairManifestDerivedState: installedConnectorManifestRegistration.repairManifestDerivedState,
    store,
  });
  return { service, store };
}

async function retained(): Promise<{ id: string | undefined; publisher: string | undefined }> {
  const stored = (await getConnectorManifest(KEY)) as {
    source_declaration?: { publisher?: { id?: string }; source?: { id?: string } };
  } | null;
  return { id: stored?.source_declaration?.source?.id, publisher: stored?.source_declaration?.publisher?.id };
}

const GRANT_LEGACY = "grt_identity_move_legacy";
const GRANT_UNRELATED = "grt_identity_move_unrelated";
const OLD_TOKEN = "tok_identity_move_existing";
const PACKAGE = "pkg_identity_move";
const ISSUED_AT = "2026-01-01T00:00:00.000Z";

function grantJson(grantId: string, sourceId: string): string {
  const declaration = declarationFor(profileFor("0.9.0"), sourceId);
  return JSON.stringify({
    access_mode: "continuous",
    client: { client_id: "client-move" },
    grant_id: grantId,
    issued_at: ISSUED_AT,
    purpose_code: "https://pdpp.dev/purpose/analytics",
    source: { id: sourceId, kind: "connector" },
    source_declaration: { version: declaration.declaration_version },
    streams: [{ fields: ["id"], required_fields: ["id"], instance_ids: ["cin_move"], name: READ_STREAM }],
    subject: { id: "owner" },
    version: "0.1.0",
  });
}

function memberJson(sourceId: string): string {
  return JSON.stringify({ connection_id: "cin_move", display_name: "ChatGPT", id: sourceId, kind: "connector" });
}

/** Rows that name the legacy source id, plus one grant that names another source and must not move. */
async function seedReferences(backend: Backend): Promise<void> {
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().upsert({
    connectorId: KEY,
    connectorInstanceId: "cin_move",
    createdAt: now,
    displayName: "Identity move",
    ownerSubjectId: "owner",
    sourceBinding: { identity: "identity-move" },
    sourceBindingKey: "identity-move",
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
  if (backend === "postgres") {
    await postgresQuery(
      `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
       VALUES($1, 'cin_move', $2, 'record-kept-after-move', '{"id":"record-kept-after-move"}'::jsonb, $3, 'record-kept-after-move')`,
      [KEY, READ_STREAM, now]
    );
  } else {
    getDb().prepare(
      `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at)
       VALUES(?, 'cin_move', ?, 'record-kept-after-move', '{"id":"record-kept-after-move"}', ?)`
    ).run(KEY, READ_STREAM, now);
  }
  const grants: [string, string][] = [
    [GRANT_LEGACY, LEGACY_SOURCE],
    [GRANT_UNRELATED, UNRELATED_SOURCE],
  ];
  if (backend === "postgres") {
    for (const [grantId, sourceId] of grants) {
      await postgresQuery(
        `INSERT INTO grants(grant_id, subject_id, client_id, storage_binding_json, grant_json, access_mode, status, issued_at)
         VALUES($1, 'owner', 'client-move', '{"connector_id":"chatgpt"}'::jsonb, $2::jsonb, 'continuous', 'active', $3)`,
        [grantId, grantJson(grantId, sourceId), ISSUED_AT]
      );
    }
    await postgresQuery(
      `INSERT INTO tokens(token_id,grant_id,subject_id,client_id,token_kind)
       VALUES($1,$2,'owner','client-move','client')`,
      [accessTokenIdOf(OLD_TOKEN), GRANT_LEGACY]
    );
    await postgresQuery(
      `INSERT INTO grant_packages(package_id, subject_id, client_id, status, package_json, created_at, approved_at)
       VALUES($1, 'owner', 'client-move', 'active', '{}'::jsonb, $2, $2)`,
      [PACKAGE, ISSUED_AT]
    );
    await postgresQuery(
      `INSERT INTO grant_package_members(package_id, grant_id, token_id, source_json, status, added_at)
       VALUES($1, $2, 'tok_move', $3::jsonb, 'active', $4)`,
      [PACKAGE, GRANT_LEGACY, memberJson(LEGACY_SOURCE), ISSUED_AT]
    );
    await postgresQuery(
      `INSERT INTO pairwise_identity_handles(issuer, subject_id, client_id, kind, source_id, internal_id, handle)
       VALUES('issuer-move', 'owner', 'client-move', 'grantor', $1, 'internal-move', 'handle-move')`,
      [LEGACY_SOURCE]
    );
    await postgresQuery(
      `INSERT INTO pairwise_as_instance_authority(subject_id, internal_instance_id, canonical_source_id, declaration_version)
       VALUES('owner', 'cin_move', $1, 'v1')`,
      [LEGACY_SOURCE]
    );
    await postgresQuery(
      `INSERT INTO pairwise_as_instance_authority_versions(subject_id, internal_instance_id, canonical_source_id, declaration_version)
       VALUES('owner', 'cin_move', $1, 'v1')`,
      [LEGACY_SOURCE]
    );
    await postgresQuery(
      `INSERT INTO source_webhook_events(source_id, event_id, body_hash, received_at) VALUES($1, 'event-move', 'hash', $2)`,
      [LEGACY_SOURCE, ISSUED_AT]
    );
    await postgresQuery(
      `INSERT INTO source_webhook_run_receipts(source_id, event_id, body_hash, connector_id, connector_instance_id, owner_subject_id, action, run_id, trace_id, started_at)
       VALUES($1, 'event-move', 'hash', $2, 'cin_move', 'owner', 'schedule_run', 'run-move', 'trace-move', $3)`,
      [LEGACY_SOURCE, KEY, ISSUED_AT]
    );
    return;
  }
  const db = getDb();
  const insertGrant = db.prepare(
    `INSERT INTO grants(grant_id, subject_id, client_id, storage_binding_json, grant_json, access_mode, status, issued_at)
     VALUES(?, 'owner', 'client-move', '{"connector_id":"chatgpt"}', ?, 'continuous', 'active', ?)`
  );
  for (const [grantId, sourceId] of grants) {
    insertGrant.run(grantId, grantJson(grantId, sourceId), ISSUED_AT);
  }
  db.prepare(`INSERT INTO tokens(token_id,grant_id,subject_id,client_id,token_kind)
    VALUES(?,?,'owner','client-move','client')`).run(accessTokenIdOf(OLD_TOKEN), GRANT_LEGACY);
  db.prepare(
    `INSERT INTO grant_packages(package_id, subject_id, client_id, status, package_json, created_at, approved_at)
     VALUES(?, 'owner', 'client-move', 'active', '{}', ?, ?)`
  ).run(PACKAGE, ISSUED_AT, ISSUED_AT);
  db.prepare(
    `INSERT INTO grant_package_members(package_id, grant_id, token_id, source_json, status, added_at)
     VALUES(?, ?, 'tok_move', ?, 'active', ?)`
  ).run(PACKAGE, GRANT_LEGACY, memberJson(LEGACY_SOURCE), ISSUED_AT);
  db.prepare(
    `INSERT INTO pairwise_identity_handles(issuer, subject_id, client_id, kind, source_id, internal_id, handle)
     VALUES('issuer-move', 'owner', 'client-move', 'grantor', ?, 'internal-move', 'handle-move')`
  ).run(LEGACY_SOURCE);
  db.prepare(
    `INSERT INTO pairwise_as_instance_authority(subject_id, internal_instance_id, canonical_source_id, declaration_version)
     VALUES('owner', 'cin_move', ?, 'v1')`
  ).run(LEGACY_SOURCE);
  db.prepare(
    `INSERT INTO pairwise_as_instance_authority_versions(subject_id, internal_instance_id, canonical_source_id, declaration_version)
     VALUES('owner', 'cin_move', ?, 'v1')`
  ).run(LEGACY_SOURCE);
  db.prepare("INSERT INTO source_webhook_events(source_id, event_id, body_hash, received_at) VALUES(?, 'event-move', 'hash', ?)").run(LEGACY_SOURCE, ISSUED_AT);
  db.prepare(
    `INSERT INTO source_webhook_run_receipts(source_id, event_id, body_hash, connector_id, connector_instance_id, owner_subject_id, action, run_id, trace_id, started_at)
     VALUES(?, 'event-move', 'hash', ?, 'cin_move', 'owner', 'schedule_run', 'run-move', 'trace-move', ?)`
  ).run(LEGACY_SOURCE, KEY, ISSUED_AT);
}

interface References {
  readonly grant: string;
  readonly unrelatedGrant: string;
  readonly member: string;
  readonly handle: string;
}

async function readReferences(backend: Backend): Promise<References> {
  // SQLite returns JSON columns as text; PostgreSQL returns JSONB as parsed objects.
  const parsed = (json: unknown) => (typeof json === "string" ? JSON.parse(json) : json);
  const sourceOf = (json: unknown) => (parsed(json) as { source: { id: string } }).source.id;
  const memberIdOf = (json: unknown) => (parsed(json) as { id: string }).id;
  if (backend === "postgres") {
    const grants = await postgresQuery<{ grant_id: string; grant_json: unknown }>(
      "SELECT grant_id, grant_json FROM grants WHERE grant_id IN ($1, $2)",
      [GRANT_LEGACY, GRANT_UNRELATED]
    );
    const members = await postgresQuery<{ source_json: unknown }>(
      "SELECT source_json FROM grant_package_members WHERE package_id = $1",
      [PACKAGE]
    );
    const handles = await postgresQuery<{ source_id: string }>(
      "SELECT source_id FROM pairwise_identity_handles WHERE handle = 'handle-move'"
    );
    const byId = new Map(grants.rows.map((row) => [row.grant_id, sourceOf(row.grant_json)]));
    return {
      grant: byId.get(GRANT_LEGACY) ?? "",
      handle: handles.rows[0]?.source_id ?? "",
      member: memberIdOf(members.rows[0]?.source_json),
      unrelatedGrant: byId.get(GRANT_UNRELATED) ?? "",
    };
  }
  const db = getDb();
  const grantSource = (grantId: string) => {
    const row = db.prepare("SELECT grant_json FROM grants WHERE grant_id = ?").get(grantId) as { grant_json: string };
    return sourceOf(row.grant_json);
  };
  const member = db.prepare("SELECT source_json FROM grant_package_members WHERE package_id = ?").get(PACKAGE) as {
    source_json: string;
  };
  const handle = db.prepare("SELECT source_id FROM pairwise_identity_handles WHERE handle = 'handle-move'").get() as {
    source_id: string;
  };
  return {
    grant: grantSource(GRANT_LEGACY),
    handle: handle.source_id,
    member: memberIdOf(member.source_json),
    unrelatedGrant: grantSource(GRANT_UNRELATED),
  };
}

const UNMOVED: References = {
  grant: LEGACY_SOURCE,
  handle: LEGACY_SOURCE,
  member: LEGACY_SOURCE,
  unrelatedGrant: UNRELATED_SOURCE,
};

function oldActivationFixture(shape: "nested" | "top" | "both" = "nested"): { record: Record<string, unknown>; canonical: string; revision: string; activationId: string } {
  const profile = profileFor("0.9.0");
  const declaration = structuredClone(declarationFor(profile, LEGACY_SOURCE)) as unknown as Record<string, unknown>;
  const extensions = declaration.extensions as Record<string, unknown>;
  const collection = extensions[COLLECTION_PROFILE_URI] as Record<string, unknown>;
  if (shape !== "top") {
    declaration.extensions = { ...extensions, [COLLECTION_PROFILE_URI]: { ...collection, legacy_source_ids: ["https://old.example/id"] } };
  }
  const content = { ...declaration };
  delete content.declaration_version;
  const stableJson = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.entries(value as Record<string, unknown>).filter(([, child]) => child !== undefined)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
  };
  declaration.declaration_version = `reference.legacy-connector-projection.v1:sha256:${createHash("sha256").update(stableJson(content)).digest("hex")}`;
  const manifest = { ...profile, ...(shape === "nested" ? {} : { legacy_source_ids: ["https://old.example/id"] }), source_declaration: declaration };
  const record = {
    activatedAt: ISSUED_AT, bindings: {}, configDigest: CONFIG_DIGEST, connectorId: KEY,
    digest: `sha256:${"a".repeat(64)}`, entrypointPath: "dist/index.mjs", entrypointSha256: `sha256:${"b".repeat(64)}`,
    manifest, manifestPath: "profile/collection-profile.json", manifestSha256: `sha256:${"c".repeat(64)}`,
    provenancePath: "provenance.json", provenanceSha256: `sha256:${"d".repeat(64)}`,
    registry: "ghcr.io", repository: "example/connectors", root: "/connectors/chatgpt", tier: "supported", version: "0.9.0",
  };
  const canonicalize = (value: unknown): string => JSON.stringify(value, (_key, candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return candidate;
    return Object.fromEntries(Object.keys(candidate).sort().map((key) => [key, candidate[key]]));
  });
  const canonical = canonicalize(manifest);
  const revision = `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
  const activationId = `sha256:${createHash("sha256").update(canonicalize({
    configDigest: record.configDigest, digest: record.digest, entrypointPath: record.entrypointPath,
    entrypointSha256: record.entrypointSha256, manifestRevision: revision, manifestSha256: record.manifestSha256,
    provenanceSha256: record.provenanceSha256, root: record.root,
  })).digest("hex")}`;
  return { record, canonical, revision, activationId };
}

test("migration repairs an activation record even when its canonical manifest is already clean", () => {
  const fixture = oldActivationFixture("top");
  const canonical = JSON.parse(fixture.canonical) as Record<string, unknown>;
  delete canonical.legacy_source_ids;
  const rewritten = rewriteRetiredSourceFieldActivation(JSON.stringify(fixture.record), JSON.stringify(canonical));
  assert.equal(rewritten.changed, true);
  assert.equal(rewritten.recordJson.includes("legacy_source_ids"), false);
});

/** The connector as an instance registered it before declarations: the legacy projection of its manifest. */
async function seedHistoricalProjection(
  backend: Backend,
  sourceId = LEGACY_SOURCE,
  manifestUri = LEGACY_SOURCE
): Promise<void> {
  const profile = profileFor("0.9.0", manifestUri);
  const manifest = {
    ...profile,
    connector_id: KEY,
    connector_key: KEY,
    source_declaration: snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest(profile, {
      connectorImplementationId: `https://implementations.example/connectors/${KEY}`,
      publisherId: LEGACY_PUBLISHER,
      sourceId,
    }),
  };
  if (backend === "postgres") {
    await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES($1, $2::jsonb)", [KEY, JSON.stringify(manifest)]);
  } else {
    getDb().prepare("INSERT INTO connectors(connector_id, manifest) VALUES(?, ?)").run(KEY, JSON.stringify(manifest));
  }
  assert.deepEqual(await retained(), { id: sourceId, publisher: LEGACY_PUBLISHER });
  await seedReferences(backend);
}

async function execute(backend: Backend, postgresSql: string, sqliteSql: string, params: string[]): Promise<void> {
  if (backend === "postgres") {
    await postgresQuery(postgresSql, params);
    return;
  }
  getDb().prepare(sqliteSql).run(...params);
}

async function withDataDir(run: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-identity-move-"));
  try {
    await run(dataDir);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
}

const SCENARIOS: Array<{ coldPostgres?: boolean; name: string; run: (backend: Backend) => Promise<void> }> = [
  {
    coldPostgres: true,
    name: "boot repairs a legacy connector inserted after the migration receipt",
    run: (backend) => withDataDir(async (dataDir) => {
      if (backend === "sqlite") { closeDb(); initDb(join(dataDir, "upgrade.sqlite")); }
      const fixture = oldActivationFixture("top");
      await execute(backend, "INSERT INTO connectors(connector_id,manifest) VALUES($1,$2::jsonb)",
        "INSERT INTO connectors(connector_id,manifest) VALUES(?,?)", [KEY, fixture.canonical]);
      const reboot = async () => {
        if (backend === "postgres") { await bootstrapPostgresSchema(); }
        else { closeDb(); initDb(join(dataDir, "upgrade.sqlite")); }
      };
      await reboot();
      await execute(backend, "INSERT INTO connectors(connector_id,manifest) VALUES($1,$2::jsonb)",
        "INSERT INTO connectors(connector_id,manifest) VALUES(?,?)", ["late", fixture.canonical]);
      await execute(backend, "INSERT INTO connector_installs(connector_id,record_json,updated_at) VALUES($1,$2,$3)",
        "INSERT INTO connector_installs(connector_id,record_json,updated_at) VALUES(?,?,?)", ["late", JSON.stringify(fixture.record), ISSUED_AT]);
      await execute(backend,
        "INSERT INTO connector_activations(connector_id,state,record_json,canonical_manifest_json,manifest_revision,activation_id,attempt_id,updated_at) VALUES($1,'active',$2,$3,$4,$5,'late',$6)",
        "INSERT INTO connector_activations(connector_id,state,record_json,canonical_manifest_json,manifest_revision,activation_id,attempt_id,updated_at) VALUES(?,'active',?,?,?,?,'late',?)",
        ["late", JSON.stringify(fixture.record), fixture.canonical, fixture.revision, fixture.activationId, ISSUED_AT]);
      await reboot();
      const row = backend === "postgres"
        ? (await postgresQuery<{ manifest: unknown }>("SELECT manifest FROM connectors WHERE connector_id=$1", ["late"])).rows[0]
        : getDb().prepare("SELECT manifest FROM connectors WHERE connector_id=?").get<{ manifest: unknown }>("late");
      assert.equal(JSON.stringify(row?.manifest).includes("legacy_source_ids"), false);
      const activation = backend === "postgres"
        ? (await postgresQuery("SELECT record_json,canonical_manifest_json FROM connector_activations WHERE connector_id=$1", ["late"])).rows[0]
        : getDb().prepare("SELECT record_json,canonical_manifest_json FROM connector_activations WHERE connector_id=?").get("late");
      const install = backend === "postgres"
        ? (await postgresQuery("SELECT record_json FROM connector_installs WHERE connector_id=$1", ["late"])).rows[0]
        : getDb().prepare("SELECT record_json FROM connector_installs WHERE connector_id=?").get("late");
      assert.equal(JSON.stringify(activation).includes("legacy_source_ids"), false);
      assert.equal(JSON.stringify(install).includes("legacy_source_ids"), false);
      const ledger = backend === "postgres"
        ? (await postgresQuery("SELECT * FROM storage_migration_ledger WHERE migration_id=$1", ["retired_collection_source_ids_v1"])).rows[0]
        : getDb().prepare("SELECT * FROM storage_migration_ledger WHERE migration_id=?").get("retired_collection_source_ids_v1");
      await reboot();
      const after = backend === "postgres"
        ? (await postgresQuery("SELECT * FROM storage_migration_ledger WHERE migration_id=$1", ["retired_collection_source_ids_v1"])).rows[0]
        : getDb().prepare("SELECT * FROM storage_migration_ledger WHERE migration_id=?").get("retired_collection_source_ids_v1");
      assert.deepEqual(after, ledger);
    }),
  },
  ...(["nested", "top", "both"] as const).map((shape) => ({
    coldPostgres: true,
    name: `boot migration removes ${shape} retired fields from stored manifests and activations`,
    run: (backend: Backend) => withDataDir(async (dataDir) => {
      if (backend === "sqlite") {
        closeDb();
        initDb(join(dataDir, "upgrade.sqlite"));
      }
      const fixture = oldActivationFixture(shape);
      const now = new Date().toISOString();
      await execute(backend,
        "INSERT INTO connectors(connector_id,manifest) VALUES($1,$2::jsonb)",
        "INSERT INTO connectors(connector_id,manifest) VALUES(?,?)", [KEY, fixture.canonical]);
      await execute(backend,
        "INSERT INTO connector_installs(connector_id,record_json,updated_at) VALUES($1,$2,$3)",
        "INSERT INTO connector_installs(connector_id,record_json,updated_at) VALUES(?,?,?)",
        [KEY, JSON.stringify(fixture.record), now]);
      await execute(backend,
        `INSERT INTO connector_activations(connector_id,state,record_json,canonical_manifest_json,manifest_revision,activation_id,attempt_id,updated_at)
         VALUES($1,'active',$2,$3,$4,$5,'attempt-old',$6)`,
        `INSERT INTO connector_activations(connector_id,state,record_json,canonical_manifest_json,manifest_revision,activation_id,attempt_id,updated_at)
         VALUES(?,'active',?,?,?,?,'attempt-old',?)`,
        [KEY, JSON.stringify(fixture.record), fixture.canonical, fixture.revision, fixture.activationId, now]);
      if (backend === "postgres") {
        await postgresQuery("DELETE FROM storage_migration_ledger WHERE migration_id='retired_collection_source_ids_v1'");
        await bootstrapPostgresSchema();
      } else {
        getDb().prepare("DELETE FROM storage_migration_ledger WHERE migration_id='retired_collection_source_ids_v1'").run();
        closeDb();
        initDb(join(dataDir, "upgrade.sqlite"));
      }
      const stored = await getConnectorManifest(KEY);
      assert.ok(stored);
      assert.equal(JSON.stringify(stored).includes("legacy_source_ids"), false);
      const rows = await listRunnableConnectorActivations();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.record.connectorId, KEY);
      assert.equal(JSON.stringify(rows[0]?.canonicalManifest).includes("legacy_source_ids"), false);
      assert.equal(JSON.stringify(rows[0]?.record.manifest).includes("legacy_source_ids"), false);
      const install = backend === "postgres"
        ? (await postgresQuery<{ record_json: string }>("SELECT record_json FROM connector_installs WHERE connector_id=$1", [KEY])).rows[0]
        : getDb().prepare("SELECT record_json FROM connector_installs WHERE connector_id=?").get<{ record_json: string }>(KEY);
      assert.ok(install);
      assert.equal(install.record_json.includes("legacy_source_ids"), false);
      const before = JSON.stringify(rows[0]);
      if (backend === "postgres") {
        await postgresQuery("DELETE FROM storage_migration_ledger WHERE migration_id='retired_collection_source_ids_v1'");
        await bootstrapPostgresSchema();
      } else {
        getDb().prepare("DELETE FROM storage_migration_ledger WHERE migration_id='retired_collection_source_ids_v1'").run();
        closeDb();
        initDb(join(dataDir, "upgrade.sqlite"));
      }
      assert.equal(JSON.stringify((await listRunnableConnectorActivations())[0]), before, "migration is idempotent");
      const evidence = backend === "postgres"
        ? await postgresQuery("SELECT 1 FROM connector_activation_source_identity_evidence WHERE connector_id=$1", [KEY])
        : getDb().prepare("SELECT 1 FROM connector_activation_source_identity_evidence WHERE connector_id=?").get(KEY);
      if (backend === "postgres") assert.equal((evidence as { rowCount: number }).rowCount, 1);
      else assert.ok(evidence);
      const replay = fixture.record.manifest as Record<string, unknown>;
      await assert.rejects(() => registerConnector(replay), /legacy_source_ids is retired/);
    }),
  })),
  {
    name: "a verified install cannot move a real retained source identity",
    run: (backend) => withDataDir(async (dataDir) => {
      await seedHistoricalProjection(backend, OTHER_SOURCE);
      assert.equal((await retained()).id, OTHER_SOURCE);
      const declared = versionWith("1.0.0", DECLARED_SOURCE);
      const { service } = serviceFor(dataDir, [declared]);
      await assert.rejects(() => service.install(KEY, declared.entry.digest), ALREADY_BOUND_CURRENT);
      assert.equal((await retained()).id, OTHER_SOURCE);
    }),
  },
  {
    name: "a same-key update cannot overwrite an admitted current source.id",
    run: async () => {
      await registerConnector({ ...profileFor("1.0.0"), source: { id: DECLARED_SOURCE } });
      const previous = await getConnectorManifest(KEY);
      const keyOnlyUpdate = profileFor("1.1.0");
      delete keyOnlyUpdate.manifest_uri;
      await assert.rejects(() => registerConnector({ ...keyOnlyUpdate, source: { id: OTHER_SOURCE } }), ALREADY_BOUND_CURRENT);
      assert.deepEqual(await getConnectorManifest(KEY), previous);
    },
  },
  {
    name: "a verified declaration moves the synthetic identity independently of document provenance",
    run: (backend) => withDataDir(async (dataDir) => {
      await seedHistoricalProjection(backend, LEGACY_SOURCE, "https://documents.example/legacy-profile.json");
      const declared = versionWith("1.0.0", DECLARED_SOURCE, "https://documents.example/current-profile.json");
      const { service } = serviceFor(dataDir, [declared]);
      await service.install(KEY, declared.entry.digest);
      assert.equal((await retained()).id, DECLARED_SOURCE);
      assert.deepEqual(await readReferences(backend), {
        grant: DECLARED_SOURCE,
        handle: DECLARED_SOURCE,
        member: DECLARED_SOURCE,
        unrelatedGrant: UNRELATED_SOURCE,
      });
    }),
  },
  {
    name: "a current source remains immutable after an update omits source.id",
    run: async () => {
      await registerConnector({ ...profileFor("1.0.0"), source: { id: DECLARED_SOURCE } });
      const keyOnlyUpdate = profileFor("1.1.0");
      delete keyOnlyUpdate.manifest_uri;
      await registerConnector(keyOnlyUpdate);
      const afterUpdate = await getConnectorManifest(KEY) as {
        source_declaration?: { extensions?: Record<string, { declared_source_id?: string }> };
      };
      assert.equal(afterUpdate.source_declaration?.extensions?.[COLLECTION_PROFILE_URI]?.declared_source_id, DECLARED_SOURCE);
      await assert.rejects(() => registerConnector({
        ...profileFor("1.2.0"),
        source: { id: OTHER_SOURCE },
      }), ALREADY_BOUND_CURRENT);
      assert.equal((await retained()).id, DECLARED_SOURCE);
      assert.deepEqual(await getConnectorManifest(KEY), afterUpdate);
    },
  },
  {
    name: "legacy activation rehydration preserves the moved source identity",
    run: (backend) =>
      withDataDir(async (dataDir) => {
        await seedHistoricalProjection(backend);
        const declared = versionWith("1.0.0", DECLARED_SOURCE);
        const { service, store } = serviceFor(dataDir, [declared]);
        await service.install(KEY, declared.entry.digest);
        const installed = await store.getActive(KEY);
        assert.ok(installed);
        await execute(
          backend,
          "INSERT INTO connector_installs(connector_id, record_json, updated_at) VALUES($1, $2, $3)",
          "INSERT INTO connector_installs(connector_id, record_json, updated_at) VALUES(?, ?, ?)",
          [KEY, JSON.stringify(installed), new Date().toISOString()]
        );

        const activation = await getConnectorActivation(KEY);
        assert.equal(activation?.state, "active");
        assert.equal((activation?.canonicalManifest.source_declaration as { source: { id: string } }).source.id, DECLARED_SOURCE);
      }),
  },
  {
    name: "a verified package moves the synthetic identity and every reference to the declared source",
    run: (backend) =>
      withDataDir(async (dataDir) => {
        await seedHistoricalProjection(backend);
        const beforeMove = await introspect(OLD_TOKEN);
        assert.equal(beforeMove.active, true, `complete legacy grant must introspect before move: ${JSON.stringify(beforeMove)}`);
        const declared = versionWith("1.0.0", DECLARED_SOURCE);
        const { service } = serviceFor(dataDir, [declared]);
        await service.install(KEY, declared.entry.digest);
        assert.equal((await retained()).id, DECLARED_SOURCE);
        assert.notEqual((await retained()).publisher, LEGACY_PUBLISHER);
        const movedManifest = await getConnectorManifest(KEY);
        assert.deepEqual(await readReferences(backend), {
          grant: DECLARED_SOURCE,
          handle: DECLARED_SOURCE,
          member: DECLARED_SOURCE,
          unrelatedGrant: UNRELATED_SOURCE,
        });
        if (backend === "postgres") {
          const events = await postgresQuery<{ source_id: string }>("SELECT source_id FROM source_webhook_events WHERE event_id = 'event-move'");
          const receipts = await postgresQuery<{ source_id: string }>("SELECT source_id FROM source_webhook_run_receipts WHERE event_id = 'event-move'");
          const authority = await postgresQuery<{ canonical_source_id: string }>(
            "SELECT canonical_source_id FROM pairwise_as_instance_authority WHERE internal_instance_id = 'cin_move'"
          );
          const authorityVersion = await postgresQuery<{ aliases: string[]; canonical_source_id: string }>(
            "SELECT canonical_source_id, accepted_legacy_source_aliases_json AS aliases FROM pairwise_as_instance_authority_versions WHERE internal_instance_id = 'cin_move'"
          );
          assert.equal(events.rows[0]?.source_id, DECLARED_SOURCE);
          assert.equal(receipts.rows[0]?.source_id, DECLARED_SOURCE);
          assert.equal(authority.rows[0]?.canonical_source_id, DECLARED_SOURCE);
          assert.equal(authorityVersion.rows[0]?.canonical_source_id, DECLARED_SOURCE, "the versioned authority follows the moved grants");
          assert.deepEqual(authorityVersion.rows[0]?.aliases, [LEGACY_SOURCE], "and keeps the id it was accepted under");
        } else {
          const db = getDb();
          assert.equal((db.prepare("SELECT source_id FROM source_webhook_events WHERE event_id = 'event-move'").get() as { source_id: string }).source_id, DECLARED_SOURCE);
          assert.equal((db.prepare("SELECT source_id FROM source_webhook_run_receipts WHERE event_id = 'event-move'").get() as { source_id: string }).source_id, DECLARED_SOURCE);
          assert.equal(
            (db.prepare("SELECT canonical_source_id FROM pairwise_as_instance_authority WHERE internal_instance_id = 'cin_move'").get() as { canonical_source_id: string }).canonical_source_id,
            DECLARED_SOURCE
          );
          const version = db
            .prepare("SELECT canonical_source_id, accepted_legacy_source_aliases_json AS aliases FROM pairwise_as_instance_authority_versions WHERE internal_instance_id = 'cin_move'")
            .get() as { aliases: string; canonical_source_id: string };
          assert.equal(version.canonical_source_id, DECLARED_SOURCE, "the versioned authority follows the moved grants");
          assert.deepEqual(JSON.parse(version.aliases), [LEGACY_SOURCE], "and keeps the id it was accepted under");
        }
        const introspection = await introspect(OLD_TOKEN);
        assert.equal(introspection.active, true, `existing tokens with a complete source declaration remain valid: ${JSON.stringify(introspection)}`);
        const grant = introspection.grant as Record<string, unknown>;
        assert.equal((grant.source as { id: string }).id, DECLARED_SOURCE);
        const records = await queryRecords(
          { connectorId: KEY, connectorInstanceId: "cin_move" },
          READ_STREAM,
          grant as unknown as Parameters<typeof queryRecords>[2],
          {},
          movedManifest as Parameters<typeof queryRecords>[4]
        );
        assert.deepEqual(records.data.map((record) => record.data), [{ id: "record-kept-after-move" }]);

        // Reinstalling the same package is not a second move.
        await service.install(KEY, declared.entry.digest);
        assert.equal((await retained()).id, DECLARED_SOURCE);
        assert.deepEqual(await getConnectorManifest(KEY), movedManifest);

        // The moved identity is now a published declaration, so a later rebinding is refused.
        const rebinding = versionWith("1.1.0", OTHER_SOURCE);
        const later = serviceFor(dataDir, [declared, rebinding]);
        await assert.rejects(() => later.service.install(KEY, rebinding.entry.digest), ALREADY_BOUND_CURRENT);
        assert.equal((await retained()).id, DECLARED_SOURCE);
        assert.equal((await readReferences(backend)).grant, DECLARED_SOURCE);
        // The same refusal through Update is not an older setup either: the identity was moved by the install above.
        const latest = { ...rebinding, entry: { ...rebinding.entry, latest: true } };
        const updating = serviceFor(dataDir, [declared, latest]);
        await assert.rejects(() => updating.service.update(KEY), ALREADY_BOUND_CURRENT);
        assert.equal((await updating.store.getActive(KEY))?.digest, declared.entry.digest);
        assert.equal((await retained()).id, DECLARED_SOURCE);
      }),
  },
  {
    name: "a verified package for a different connector key does not move the identity",
    run: (backend) =>
      withDataDir(async (dataDir) => {
        await seedHistoricalProjection(backend);
        const profile = { ...profileFor("1.0.0"), connector_id: "elsewhere", connector_key: "elsewhere" };
        const profileBytes = JSON.stringify(profile, null, 2);
        const base = versionWith("1.0.0", DECLARED_SOURCE);
        const foreign: Version = {
          ...base,
          entry: { ...base.entry, digest: `sha256:${createHash("sha256").update(profileBytes).digest("hex")}` },
          profileBytes,
          sidecar: JSON.stringify(declarationFor(profile, DECLARED_SOURCE), null, 2),
        };
        const { service } = serviceFor(dataDir, [foreign]);
        await assert.rejects(() => service.install(KEY, foreign.entry.digest), PROFILE_KEY_MISMATCH);
        assert.deepEqual(await retained(), { id: LEGACY_SOURCE, publisher: LEGACY_PUBLISHER });
        assert.deepEqual(await readReferences(backend), UNMOVED);
      }),
  },
  {
    name: "a declaration that the installer did not verify does not move the identity",
    run: async (backend) => {
      await seedHistoricalProjection(backend);
      const profile = profileFor("1.0.0");
      await assert.rejects(
        () => registerConnector({ ...profile, source_declaration: declarationFor(profile, DECLARED_SOURCE) }),
        ALREADY_BOUND_LEGACY
      );
      assert.deepEqual(await retained(), { id: LEGACY_SOURCE, publisher: LEGACY_PUBLISHER });
      assert.deepEqual(await readReferences(backend), UNMOVED);
    },
  },
  {
    name: "a synthetic identity shared by another connector does not move",
    run: (backend) =>
      withDataDir(async (dataDir) => {
        await seedHistoricalProjection(backend);
        await execute(
          backend,
          "INSERT INTO connectors(connector_id, manifest) SELECT 'chatgpt-copy', manifest FROM connectors WHERE connector_id = $1",
          "INSERT INTO connectors(connector_id, manifest) SELECT 'chatgpt-copy', manifest FROM connectors WHERE connector_id = ?",
          [KEY]
        );
        const declared = versionWith("1.0.0", DECLARED_SOURCE);
        const { service } = serviceFor(dataDir, [declared]);
        await assert.rejects(() => service.install(KEY, declared.entry.digest), SHARED);
        assert.deepEqual(await retained(), { id: LEGACY_SOURCE, publisher: LEGACY_PUBLISHER });
        assert.deepEqual(await readReferences(backend), UNMOVED);
      }),
  },
  {
    name: "a refused update over a current identity returns the collision code and leaves the installed version active",
    run: (backend) =>
      withDataDir(async (dataDir) => {
        await seedHistoricalProjection(backend);
        const installed = versionWith("0.9.0", LEGACY_SOURCE);
        const next = versionWith("1.0.0", DECLARED_SOURCE);
        const { service, store } = serviceFor(dataDir, [installed, { ...next, entry: { ...next.entry, latest: true } }]);
        await service.install(KEY, installed.entry.digest);
        assert.equal((await store.getActive(KEY))?.digest, installed.entry.digest);
        // The installed declaration came from a verified install, so it is no longer a synthetic projection.
        await assert.rejects(() => service.update(KEY), ALREADY_BOUND_CURRENT);
        assert.equal((await store.getActive(KEY))?.digest, installed.entry.digest);
        assert.equal((await retained()).id, LEGACY_SOURCE);
        assert.deepEqual(await readReferences(backend), UNMOVED);
        assert.equal(existsSync(join(dataDir, "connectors", KEY, next.entry.digest)), false);
      }),
  },
  {
    name: "a handle already issued under the declared id for the same instance stops the move",
    run: (backend) =>
      withDataDir(async (dataDir) => {
        await seedHistoricalProjection(backend);
        await execute(
          backend,
          `INSERT INTO pairwise_identity_handles(issuer, subject_id, client_id, kind, source_id, internal_id, handle)
           VALUES('issuer-move', 'owner', 'client-move', 'grantor', $1, 'internal-move', 'handle-move-declared')`,
          `INSERT INTO pairwise_identity_handles(issuer, subject_id, client_id, kind, source_id, internal_id, handle)
           VALUES('issuer-move', 'owner', 'client-move', 'grantor', ?, 'internal-move', 'handle-move-declared')`,
          [DECLARED_SOURCE]
        );
        const declared = versionWith("1.0.0", DECLARED_SOURCE);
        const { service } = serviceFor(dataDir, [declared]);
        await assert.rejects(() => service.install(KEY, declared.entry.digest), HANDLE_TAKEN);
        assert.deepEqual(await retained(), { id: LEGACY_SOURCE, publisher: LEGACY_PUBLISHER });
        assert.deepEqual(await readReferences(backend), UNMOVED);
      }),
  },
  {
    name: "a webhook event already recorded under the declared id with other content stops the move",
    run: (backend) =>
      withDataDir(async (dataDir) => {
        await seedHistoricalProjection(backend);
        await execute(
          backend,
          "INSERT INTO source_webhook_events(source_id, event_id, body_hash, received_at) VALUES($1, 'event-move', 'other-hash', '2026-01-02T00:00:00.000Z')",
          "INSERT INTO source_webhook_events(source_id, event_id, body_hash, received_at) VALUES(?, 'event-move', 'other-hash', '2026-01-02T00:00:00.000Z')",
          [DECLARED_SOURCE]
        );
        const declared = versionWith("1.0.0", DECLARED_SOURCE);
        const { service } = serviceFor(dataDir, [declared]);
        await assert.rejects(() => service.install(KEY, declared.entry.digest), WEBHOOK_TAKEN);
        assert.deepEqual(await retained(), { id: LEGACY_SOURCE, publisher: LEGACY_PUBLISHER });
        assert.deepEqual(await readReferences(backend), UNMOVED);
      }),
  },
];

test("PostgreSQL: uninstall can overlap migration row locks", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 15000 }, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase({ closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl,
    databaseName: `pdpp_test_identity_move_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`, templateName: null }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const fixture = oldActivationFixture("top");
      await postgresQuery("INSERT INTO connector_installs(connector_id,record_json,updated_at) VALUES($1,$2,$3)", [KEY, JSON.stringify(fixture.record), ISSUED_AT]);
      await postgresQuery(`INSERT INTO connector_activations(connector_id,state,record_json,canonical_manifest_json,manifest_revision,activation_id,attempt_id,updated_at)
        VALUES($1,'active',$2,$3,$4,$5,'attempt',$6)`, [KEY, JSON.stringify(fixture.record), fixture.canonical, fixture.revision, fixture.activationId, ISSUED_AT]);
      const pool = getPostgresPool();
      const uninstall = await pool.connect();
      const connect = pool.connect.bind(pool);
      let started = false;
      let blocked = false;
      let deadlock: unknown;
      pool.connect = (async () => {
        const migration = await connect();
        const query = migration.query.bind(migration);
        const pid = (await query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        migration.query = (async (sql: string, ...args: unknown[]) => {
          if (typeof sql !== "string" || !sql.includes("FOR UPDATE") || !/FROM connector_(installs|activations) WHERE connector_id=\$1/.test(sql)) return query(sql, ...args as []);
          if (!started) {
            started = true;
            await uninstall.query("BEGIN");
            await uninstall.query("DELETE FROM connector_installs WHERE connector_id=$1", [KEY]);
          }
          const pending = query(sql, ...args as []);
          let settled = false;
          void pending.then(() => { settled = true; }, (error) => { settled = true; if (error.code === "40P01") deadlock = error; });
          const deadline = Date.now() + 5000;
          while (!settled && Date.now() < deadline) {
            const waiting = await uninstall.query<{ blocked: boolean }>("SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked", [pid]);
            if (waiting.rows[0]?.blocked) { blocked = true; break; }
          }
          if (blocked) {
            const deletion = uninstall.query("DELETE FROM connector_activations WHERE connector_id=$1", [KEY]);
            try { await deletion; await uninstall.query("COMMIT"); }
            catch (error) { if ((error as { code?: string }).code === "40P01") deadlock = error; await pending.catch(() => {}); throw error; }
          }
          return pending;
        }) as typeof migration.query;
        return migration;
      }) as typeof pool.connect;
      try { await bootstrapPostgresSchema(); assert.equal(blocked, true); if (deadlock) throw deadlock; }
      finally { pool.connect = connect as typeof pool.connect; await uninstall.query("ROLLBACK"); uninstall.release(); }
    } finally { await closePostgresStorage(); closeDb(); }
  });
});

test("PostgreSQL: uninstall can overlap the migration's final scan", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 15000 }, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase({ closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl,
    databaseName: `pdpp_test_identity_move_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`, templateName: null }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const fixture = oldActivationFixture("top");
      const clean = rewriteRetiredSourceFieldActivation(JSON.stringify(fixture.record), fixture.canonical);
      await postgresQuery("INSERT INTO connectors(connector_id,manifest) VALUES($1,$2::jsonb)", [KEY, clean.canonicalManifestJson]);
      await postgresQuery("INSERT INTO connector_installs(connector_id,record_json,updated_at) VALUES($1,$2,$3)", [KEY, clean.recordJson, ISSUED_AT]);
      await postgresQuery(`INSERT INTO connector_activations(connector_id,state,record_json,canonical_manifest_json,manifest_revision,activation_id,attempt_id,updated_at)
        VALUES($1,'active',$2,$3,$4,$5,'attempt',$6)`, [KEY, clean.recordJson, clean.canonicalManifestJson, clean.manifestRevision, clean.activationId, ISSUED_AT]);
      const pool = getPostgresPool();
      const uninstall = await pool.connect();
      const connect = pool.connect.bind(pool);
      let observedFinalScan = false;
      pool.connect = (async () => {
        const scan = await connect();
        const query = scan.query.bind(scan);
        const pid = (await query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        let sawCandidateScan = false;
        scan.query = (async (sql: string, ...args: unknown[]) => {
          if (typeof sql === "string" && sql.startsWith("SELECT connector_id,'connector' AS kind")) sawCandidateScan = true;
          if (sawCandidateScan && typeof sql === "string" && (sql.startsWith("LOCK TABLE connectors, connector_activations") || sql === "SELECT pg_advisory_xact_lock(hashtext('connector_source_ownership'))")) {
            sawCandidateScan = false;
            observedFinalScan = true;
            await uninstall.query("BEGIN");
            await uninstall.query("DELETE FROM connector_installs WHERE connector_id=$1", [KEY]);
            const pending = query(sql, ...args as []);
            // Wait until the old table lock blocks, or the new advisory lock succeeds.
            let settled = false;
            void pending.then(() => { settled = true; }, () => { settled = true; });
            const deadline = Date.now() + 5000;
            while (!settled && Date.now() < deadline) {
              const waiting = await uninstall.query<{ blocked: boolean }>("SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked", [pid]);
              if (waiting.rows[0]?.blocked) break;
            }
            const deletion = uninstall.query("DELETE FROM connector_activations WHERE connector_id=$1", [KEY]);
            void deletion.catch(() => {});
            try { const result = await pending; await deletion; await uninstall.query("COMMIT"); return result; }
            catch (error) {
              await deletion.catch(() => {});
              await uninstall.query("ROLLBACK");
              if ((error as { code?: string }).code === "40P01") throw new Error("PostgreSQL 40P01: deadlock detected", { cause: error });
              throw error;
            }
          }
          return query(sql, ...args as []);
        }) as typeof scan.query;
        return scan;
      }) as typeof pool.connect;
      try { await bootstrapPostgresSchema(); assert.equal(observedFinalScan, true); }
      finally { pool.connect = connect as typeof pool.connect; await uninstall.query("ROLLBACK"); uninstall.release(); }
    } finally { await closePostgresStorage(); closeDb(); }
  });
});

test("PostgreSQL: activation repair completes while a connector table lock is held", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 10000 }, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase({ closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl,
    databaseName: `pdpp_test_identity_move_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}` }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const old = oldActivationFixture("top");
      const clean = rewriteRetiredSourceFieldActivation(JSON.stringify(old.record), old.canonical);
      await postgresQuery("INSERT INTO connectors(connector_id,manifest) VALUES($1,$2::jsonb)", [KEY, clean.canonicalManifestJson]);
      await postgresQuery(`INSERT INTO connector_activations(connector_id,state,record_json,canonical_manifest_json,manifest_revision,activation_id,attempt_id,updated_at)
        VALUES($1,'repair_required',$2,$3,$4,$5,'repair-test',$6)`,
      [KEY, clean.recordJson, clean.canonicalManifestJson, clean.manifestRevision, clean.activationId, ISSUED_AT]);
      const scan = await getPostgresPool().connect();
      try {
        await scan.query("BEGIN");
        await scan.query("LOCK TABLE connectors IN SHARE ROW EXCLUSIVE MODE");
        await completeConnectorActivation(KEY, "repair-test");
        await scan.query("LOCK TABLE connector_activations, connector_installs IN SHARE ROW EXCLUSIVE MODE");
        await scan.query("ROLLBACK");
      } finally { scan.release(); }
    } finally { await closePostgresStorage(); closeDb(); }
  });
});

test("PostgreSQL: migration fails when legacy connectors keep arriving", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase({ closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl,
    databaseName: `pdpp_test_identity_move_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`, templateName: null }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const fixture = oldActivationFixture("top");
      await postgresQuery("DELETE FROM storage_migration_ledger WHERE migration_id='retired_collection_source_ids_v1'");
      await postgresQuery("INSERT INTO connectors(connector_id,manifest) VALUES($1,$2::jsonb)", [KEY, fixture.canonical]);
      await postgresQuery(`CREATE FUNCTION insert_repeated_legacy() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF length(OLD.connector_id) < 14 THEN
          INSERT INTO connectors(connector_id,manifest) VALUES (OLD.connector_id || 'x', OLD.manifest);
        END IF; RETURN NEW; END $$`);
      await postgresQuery("CREATE TRIGGER insert_repeated_legacy AFTER UPDATE ON connectors FOR EACH ROW EXECUTE FUNCTION insert_repeated_legacy()");
      await assert.rejects(() => bootstrapPostgresSchema(), /retired_collection_source_ids_v1.*legacy rows were still arriving/);
      const rows = await postgresQuery<{ total: string; legacy: string }>("SELECT count(*) AS total, count(*) FILTER (WHERE manifest::text LIKE '%legacy_source_ids%') AS legacy FROM connectors");
      assert.deepEqual(rows.rows[0], { total: "6", legacy: "1" });
      const receipt = await postgresQuery("SELECT status FROM storage_migration_ledger WHERE migration_id='retired_collection_source_ids_v1'");
      assert.equal(receipt.rowCount, 0);
    } finally { await closePostgresStorage(); closeDb(); }
  });
});

test("PostgreSQL: migration processes a legacy connector inserted after its initial scan", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase({ closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl,
    databaseName: `pdpp_test_identity_move_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`, templateName: null }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const fixture = oldActivationFixture("top");
      await postgresQuery("INSERT INTO connectors(connector_id,manifest) VALUES($1,$2::jsonb)", [KEY, fixture.canonical]);
      await postgresQuery(`CREATE FUNCTION insert_late_legacy() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO connectors(connector_id,manifest) VALUES ('late', OLD.manifest) ON CONFLICT DO NOTHING; RETURN NEW; END $$`);
      await postgresQuery("CREATE TRIGGER insert_late_legacy AFTER UPDATE ON connectors FOR EACH ROW WHEN (OLD.connector_id = 'chatgpt') EXECUTE FUNCTION insert_late_legacy()");
      await bootstrapPostgresSchema();
      const late = await postgresQuery<{ manifest: unknown }>("SELECT manifest FROM connectors WHERE connector_id='late'");
      assert.equal(JSON.stringify(late.rows[0]?.manifest).includes("legacy_source_ids"), false);
    } finally { await closePostgresStorage(); closeDb(); }
  });
});

for (const { coldPostgres = false, name, run } of SCENARIOS) {
  test(`SQLite: ${name}`, async () => {
    initDb(":memory:");
    try {
      await run("sqlite");
    } finally {
      closeDb();
    }
  });

  test(`PostgreSQL: ${name} (skipped: PDPP_TEST_POSTGRES_URL unset)`, {
    skip: !configuredPostgresTestUrl,
  }, async () => {
    const url = configuredPostgresTestUrl;
    assert.ok(url);
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: url,
        databaseName: `pdpp_test_identity_move_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`,
        ...(coldPostgres ? { templateName: null } : {}),
      },
      async (databaseUrl) => {
        initDb(":memory:");
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          await run("postgres");
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
}
