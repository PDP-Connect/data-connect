// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pages and searches read an installed connector's manifest without reading its files again, and nothing that starts a
 * connector does. Driven through the real install service, the SQLite store and the server's own resolvers.
 */

import assert from "node:assert/strict";
import fs, { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getConnectorManifest, registerConnector } from "../server/auth.ts";
import {
  type ConnectorInstallRecord,
  type ConnectorInstallStore,
  createConnectorInstallStore,
  inspectActiveConnector,
  readActiveConnectorManifest,
} from "../server/connector-install/index.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  buildControllerStaticSecretRunEnvResolver,
  declaredSourceForConnector,
  evaluateOwnerStreamCoverageAuthority,
} from "../server/index.ts";
import { configureSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { createSqliteConnectorInstanceCredentialStore } from "../server/stores/connector-instance-credential-store.ts";
import {
  GMAIL_CONNECTOR_ID,
  GMAIL_INSTALL_DIGEST,
  GMAIL_INSTALL_VERSION,
  gmailInstallService,
  installedGmail,
  shippedGmail,
} from "./helpers/connector-install-gmail-fixture.ts";

const NEXT_DIGEST = `sha256:${"c".repeat(64)}`;
const NEXT_VERSION = "9.1.0";
const NEXT_VARIABLE = "GMAIL_APP_PASSWORD_NEXT";

interface Installed {
  readonly dataDir: string;
  readonly install: (digest: string, manifest: Record<string, unknown>) => Promise<void>;
  readonly record: () => Promise<ConnectorInstallRecord>;
  readonly store: ConnectorInstallStore;
}

async function installed(t: TestContext): Promise<Installed> {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-manifest-remembered-"));
  const saved = { dir: process.env.PDPP_DATA_DIR, key: process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY };
  process.env.PDPP_DATA_DIR = dataDir;
  process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = "test-operator-key-do-not-use-in-prod";
  initDb(join(dataDir, "pdpp.sqlite"));
  configureSemanticBackend(makeStubBackend({ dimensions: 16 }));
  const repairs: Promise<unknown>[] = [];
  t.after(async () => {
    await Promise.allSettled(repairs);
    configureSemanticBackend(null);
    closeDb();
    restoreEnv("PDPP_DATA_DIR", saved.dir);
    restoreEnv("PDPP_CREDENTIAL_ENCRYPTION_KEY", saved.key);
    rmSync(dataDir, { force: true, recursive: true });
  });
  await registerConnector(shippedGmail, { backfillRetrievalIndexes: false });
  const install = async (digest: string, manifest: Record<string, unknown>) => {
    const service = gmailInstallService(dataDir, { onRepair: (r) => repairs.push(r) }, { digest, manifest });
    await service.install(GMAIL_CONNECTOR_ID, digest);
    await Promise.allSettled(repairs);
  };
  await install(GMAIL_INSTALL_DIGEST, installedGmail);
  const store = createConnectorInstallStore();
  const record = async () => {
    const active = await store.getActive(GMAIL_CONNECTOR_ID);
    assert.ok(active);
    return active;
  };
  return { dataDir, install, record, store };
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

/** The next version, which hands the password to the connector under another variable. */
function nextGmail(): Record<string, unknown> {
  const next = structuredClone(installedGmail) as unknown as Record<string, unknown> & {
    setup: { credential_capture: { fields: { env: string[]; name: string }[] } };
  };
  const secret = next.setup.credential_capture.fields.find((field) => field.name === "secret");
  assert.ok(secret);
  secret.env = [NEXT_VARIABLE];
  next.version = NEXT_VERSION;
  return next;
}

const version = (manifest: unknown): unknown => (manifest as { version?: unknown } | null)?.version;

/** Counts how often `run` looks at or opens something below the folder of installed connectors. */
async function filesTouched(dataDir: string, run: () => Promise<unknown>): Promise<number> {
  const folder = join(dataDir, "connectors");
  const real = { lstatSync: fs.lstatSync, openSync: fs.openSync, readFileSync: fs.readFileSync };
  let touched = 0;
  const counted = <T extends (...args: never[]) => unknown>(call: T): T =>
    ((...args: Parameters<T>) => {
      if (String(args[0]).startsWith(folder)) {
        touched += 1;
      }
      return call(...args);
    }) as T;
  Object.assign(fs, {
    lstatSync: counted(real.lstatSync as never),
    openSync: counted(real.openSync as never),
    readFileSync: counted(real.readFileSync as never),
  });
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
  return touched;
}

test("a page reads the connector files once, and a changed file still stops a run", async (t) => {
  const { dataDir, record, store } = await installed(t);
  const page = () => readActiveConnectorManifest(createConnectorInstallStore(), GMAIL_CONNECTOR_ID);

  assert.ok((await filesTouched(dataDir, page)) > 0);
  assert.equal(await filesTouched(dataDir, page), 0);

  const { manifestPath, root } = await record();
  writeFileSync(join(root, manifestPath), JSON.stringify({ ...installedGmail, version: "6.6.6" }));
  assert.equal(version(await page()), GMAIL_INSTALL_VERSION, "the page keeps the manifest that was installed");
  assert.equal((await inspectActiveConnector(store, GMAIL_CONNECTOR_ID)).status, "invalid");
});

test("an update, a way back and a removal are seen by the next read", async (t) => {
  const { dataDir, install, record, store } = await installed(t);
  const page = () => readActiveConnectorManifest(store, GMAIL_CONNECTOR_ID);
  const first = await record();
  const kept = join(dataDir, "kept");
  cpSync(first.root, kept, { recursive: true });
  assert.equal(version(await page()), GMAIL_INSTALL_VERSION);

  await install(NEXT_DIGEST, nextGmail());
  assert.equal(version(await page()), NEXT_VERSION);

  // As another server process writes it: the row changes and nothing tells this process.
  const second = await record();
  cpSync(kept, first.root, { recursive: true });
  await store.activate(first);
  assert.equal(version(await page()), GMAIL_INSTALL_VERSION);
  await store.activate(second);
  assert.equal(version(await page()), NEXT_VERSION);

  await store.deactivate(GMAIL_CONNECTOR_ID);
  assert.equal(await page(), null);
});

test("a failed check is not remembered, and any change of the saved record causes a new check", async (t) => {
  const { dataDir, record, store } = await installed(t);
  const page = () => readActiveConnectorManifest(store, GMAIL_CONNECTOR_ID);
  const active = await record();
  const path = join(active.root, active.manifestPath);
  const good = fs.readFileSync(path);

  writeFileSync(path, "{}");
  assert.equal(await page(), null);
  writeFileSync(path, good);
  assert.equal(version(await page()), GMAIL_INSTALL_VERSION);
  assert.equal(await filesTouched(dataDir, page), 0);

  await store.activate({ ...active, addedLater: 1 } as ConnectorInstallRecord);
  assert.ok((await filesTouched(dataDir, page)) > 0);
});

test("an equal record in another data folder is checked for itself", async (t) => {
  const { dataDir, store } = await installed(t);
  assert.ok(await readActiveConnectorManifest(store, GMAIL_CONNECTOR_ID));
  const other = mkdtempSync(join(tmpdir(), "pdpp-manifest-other-"));
  t.after(() => rmSync(other, { force: true, recursive: true }));
  cpSync(join(dataDir, "connectors"), join(other, "connectors"), { recursive: true });

  // The record names a root in the first folder, so it is not valid for the second one.
  assert.equal(await readActiveConnectorManifest({ ...store, dataDir: other }, GMAIL_CONNECTOR_ID), null);
  assert.ok(await readActiveConnectorManifest(store, GMAIL_CONNECTOR_ID));
});

test("no reader can change a remembered manifest", async (t) => {
  const { store } = await installed(t);
  const manifests = [
    await readActiveConnectorManifest(store, GMAIL_CONNECTOR_ID),
    await getConnectorManifest(GMAIL_CONNECTOR_ID),
  ] as { streams: { name: string }[] }[];
  for (const manifest of manifests) {
    const stream = manifest.streams[0];
    assert.ok(stream);
    assert.throws(() => manifest.streams.push({ name: "added" }), TypeError);
    assert.throws(() => {
      stream.name = "changed";
    }, TypeError);
  }

  // These read the manifest and swallow what goes wrong with it.
  const before = JSON.stringify(manifests);
  const coverage = () =>
    evaluateOwnerStreamCoverageAuthority({
      referenceRevision: "test",
      summaries: [{ connector_id: GMAIL_CONNECTOR_ID }],
    });
  const first = await coverage();
  assert.deepEqual(await coverage(), first);
  await declaredSourceForConnector(GMAIL_CONNECTOR_ID, null);
  assert.equal(
    JSON.stringify([
      await readActiveConnectorManifest(store, GMAIL_CONNECTOR_ID),
      await getConnectorManifest(GMAIL_CONNECTOR_ID),
    ]),
    before
  );
});

test("the registered manifest is read again when its text changes", async (t) => {
  await installed(t);
  const first = await getConnectorManifest(GMAIL_CONNECTOR_ID);
  assert.equal(await getConnectorManifest(GMAIL_CONNECTOR_ID), first, "the same text is not checked twice");
  const save = (text: string) =>
    getDb().prepare("UPDATE connectors SET manifest = ? WHERE connector_id = ?").run(text, GMAIL_CONNECTOR_ID);

  save(JSON.stringify({ ...first, version: "9.0.1" }));
  assert.equal(version(await getConnectorManifest(GMAIL_CONNECTOR_ID)), "9.0.1");
  save("not json");
  await assert.rejects(getConnectorManifest(GMAIL_CONNECTOR_ID));
  await assert.rejects(getConnectorManifest(GMAIL_CONNECTOR_ID), "a failure is not remembered");
});

test("a run gets its password by the manifest of the files that are installed now", async (t) => {
  const { dataDir, install, store } = await installed(t);
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name,
         source_kind, source_binding_key, created_at, updated_at)
       VALUES('cin_gmail', 'owner', 'gmail', 'Gmail', 'account', 'cin_gmail', ?, ?)`
    )
    .run(now, now);
  await createSqliteConnectorInstanceCredentialStore().capture({
    connectorInstanceId: "cin_gmail",
    credentialKind: "app_password",
    now,
    ownerSubjectId: "owner",
    secret: "a test password",
  });
  const runEnv = () =>
    buildControllerStaticSecretRunEnvResolver()({
      connectorId: GMAIL_CONNECTOR_ID,
      connectorInstanceId: "cin_gmail",
      ownerSubjectId: "owner",
    });
  assert.ok(await readActiveConnectorManifest(store, GMAIL_CONNECTOR_ID));
  assert.deepEqual(Object.keys((await runEnv()) ?? {}).sort(), ["GMAIL_APP_PASSWORD", "GOOGLE_APP_PASSWORD_PDPP"]);

  await install(NEXT_DIGEST, nextGmail());
  assert.ok(await readActiveConnectorManifest(store, GMAIL_CONNECTOR_ID));
  assert.deepEqual(await runEnv(), { [NEXT_VARIABLE]: "a test password" });
  assert.ok((await filesTouched(dataDir, runEnv)) > 0, "the files are checked for each run");
});
