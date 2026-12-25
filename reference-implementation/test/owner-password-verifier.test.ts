// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { closeDb, getDb, initDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import {
  createOwnerPasswordVerifier,
  OWNER_PASSWORD_MIN_LENGTH,
  ownerPasswordLength,
  verifyOwnerPassword,
} from "../server/owner-password-verifier.ts";
import { giveAdminRecoveryCode } from "../server/people-admin-reset.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import {
  createOwnerPasswordVerifierStore,
  importLegacyOwnerPasswordFile,
  setOwnerPassword,
} from "../server/stores/owner-password-verifier-store.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { Browser } from "./helpers/people/browser.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const MIN_LENGTH_ERROR_PATTERN = /at least 15 characters/u;

async function verifyPasswordRotationFencesSessionIssuance(): Promise<void> {
  const subjectId = "owner-password-race-test";
  const passwordStore = createOwnerPasswordVerifierStore(subjectId);
  const sessionStore = getOwnerSessionStore();
  await setOwnerPassword(passwordStore, "original owner password");
  const original = await passwordStore.readVersioned();
  assert.ok(original);
  const originalRevision = original.revision;
  const now = Math.floor(Date.now() / 1000);
  const session = (idHash: string) => ({
    exp: now + 3600,
    idHash,
    iat: now,
    publicId: `session-${idHash}`,
    label: "Test browser",
    ipAddress: null,
    userAgent: null,
    deviceKey: idHash,
    lastSeenAt: now,
    revokedAt: null,
    sub: subjectId,
  });

  // Login can verify the old password before the reset starts. If rotation
  // commits before session issuance, the verifier revision fence rejects it.
  const staleLoginSession = session("stale-login");
  const replacementVerifier = await createOwnerPasswordVerifier("replacement owner password");
  assert.equal(await passwordStore.writeAndRevokeAccess(replacementVerifier, subjectId), true);
  assert.equal(await sessionStore.createSession(staleLoginSession, originalRevision), false);
  assert.deepEqual(await sessionStore.listSessions(subjectId, now), []);

  // If login commits first, its session is visible to the same atomic rotation
  // and is revoked before the password change operation returns.
  const current = await passwordStore.readVersioned();
  assert.ok(current);
  const acceptedLoginSession = session("accepted-login");
  assert.equal(await sessionStore.createSession(acceptedLoginSession, current.revision), true);
  const finalVerifier = await createOwnerPasswordVerifier("final owner password");
  assert.equal(await passwordStore.writeAndRevokeAccess(finalVerifier, subjectId, null, current.revision), true);
  assert.deepEqual(await sessionStore.listSessions(subjectId, now), []);
}

test("owner password verifier enforces the minimum and verifies with scrypt", async () => {
  const password = "a long owner password";
  assert.equal(OWNER_PASSWORD_MIN_LENGTH, 15);
  assert.equal(ownerPasswordLength("é".repeat(15)), 15);
  await assert.rejects(createOwnerPasswordVerifier("too short"), MIN_LENGTH_ERROR_PATTERN);

  const first = await createOwnerPasswordVerifier(password);
  const second = await createOwnerPasswordVerifier(password);
  assert.notEqual(first.salt, second.salt, "each verifier has a random salt");
  assert.notEqual(first.hash, password);
  assert.equal(await verifyOwnerPassword(password, first), true);
  assert.equal(await verifyOwnerPassword("a different password", first), false);
});

test("SQLite stores only the verifier and imports the legacy password file once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-owner-password-sqlite-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const store = createOwnerPasswordVerifierStore();
    const password = "legacy generated owner password";
    const legacyPath = join(dir, "owner-password");
    await writeFile(legacyPath, `${password}\n`, { mode: 0o600 });

    const imported = await importLegacyOwnerPasswordFile(legacyPath, store, createOwnerPasswordVerifier);
    assert.equal(imported.imported, true);
    assert.ok(imported.verifier);
    assert.equal(await verifyOwnerPassword(password, imported.verifier), true);
    await assert.rejects(readFile(legacyPath), { code: "ENOENT" });

    const row = getDb().prepare("SELECT verifier_json FROM people WHERE subject_id = ?").get("owner_local") as {
      verifier_json: string;
    };
    assert.doesNotMatch(row.verifier_json, new RegExp(password, "u"));
    assert.deepEqual(await store.read(), imported.verifier);

    const stalePath = join(dir, "stale-owner-password");
    await writeFile(stalePath, "another old password that must not win\n", { mode: 0o600 });
    const secondImport = await importLegacyOwnerPasswordFile(stalePath, store, createOwnerPasswordVerifier);
    assert.equal(secondImport.imported, false);
    assert.deepEqual(secondImport.verifier, imported.verifier);
    await assert.rejects(readFile(stalePath), { code: "ENOENT" });
  } finally {
    closeDb();
    await rm(dir, { force: true, recursive: true });
  }
});

/** The server's settings held the owner's password and a one-time code was printed; then a password is set in the app. */
async function verifyFirstPasswordEndsOneTimeCode(): Promise<void> {
  const people = createPeopleStore();
  const owner = await people.adoptInstallOwner("owner_local");
  await giveAdminRecoveryCode(people, owner, "one-time-code-hash");
  assert.equal(await people.holdsRecoveryCode(owner, "one-time-code-hash"), true);

  const store = createOwnerPasswordVerifierStore();
  assert.equal(await store.writeIfMissing(await createOwnerPasswordVerifier("claimed owner password")), true);

  assert.equal(await people.holdsRecoveryCode(owner, "one-time-code-hash"), false, "the earlier code no longer works");
}

test("SQLite: a password set in the app ends an unused one-time code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-owner-password-code-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    await verifyFirstPasswordEndsOneTimeCode();
  } finally {
    closeDb();
    await rm(dir, { force: true, recursive: true });
  }
});

test("Postgres: a password set in the app ends an unused one-time code", { skip: TEST_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(TEST_POSTGRES_URL);
  const databaseName = `pdpp_test_owner_password_code_${crypto.randomBytes(4).toString("hex")}_1`;
  await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
    await initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await verifyFirstPasswordEndsOneTimeCode();
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
});

test("SQLite fences owner login session issuance against password rotation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-owner-password-race-sqlite-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    await verifyPasswordRotationFencesSessionIssuance();
  } finally {
    closeDb();
    await rm(dir, { force: true, recursive: true });
  }
});

test("in-memory SQLite refuses legacy import without consuming the password file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-owner-password-memory-"));
  const legacyPath = join(dir, "owner-password");
  const legacyContents = "legacy generated owner password\n";
  initDb(":memory:");
  try {
    await writeFile(legacyPath, legacyContents, { mode: 0o600 });
    const store = createOwnerPasswordVerifierStore();
    const imported = await importLegacyOwnerPasswordFile(legacyPath, store, createOwnerPasswordVerifier);

    assert.deepEqual(imported, { imported: false, verifier: null });
    assert.equal(await readFile(legacyPath, "utf8"), legacyContents);
    assert.equal(await store.read(), null);
  } finally {
    closeDb();
    await rm(dir, { force: true, recursive: true });
  }
});

test("setOwnerPassword persists a salted verifier and accepts 15 characters", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-owner-password-set-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const store = createOwnerPasswordVerifierStore();
    const password = "123456789012345";
    const verifier = await setOwnerPassword(store, password);
    assert.equal(await verifyOwnerPassword(password, verifier), true);
    assert.equal(await verifyOwnerPassword("123456789012346", verifier), false);
    await assert.rejects(setOwnerPassword(store, "short"), MIN_LENGTH_ERROR_PATTERN);
    const persisted = await store.read();
    assert.deepEqual(persisted, verifier);
  } finally {
    closeDb();
    await rm(dir, { force: true, recursive: true });
  }
});

test("Postgres stores app-managed owner password verifiers", { skip: !TEST_POSTGRES_URL }, async () => {
  assert.ok(TEST_POSTGRES_URL);
  const databaseName = `pdpp_test_owner_password_${crypto.randomBytes(4).toString("hex")}_1`;
  await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
    await initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const store = createOwnerPasswordVerifierStore();
      const password = "postgres owner password value";
      const verifier = await setOwnerPassword(store, password);
      assert.equal(await verifyOwnerPassword(password, verifier), true);
      assert.deepEqual(await store.read(), verifier);
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
});

test(
  "Postgres fences owner login session issuance against password rotation",
  { skip: !TEST_POSTGRES_URL },
  async () => {
    assert.ok(TEST_POSTGRES_URL);
    const databaseName = `pdpp_test_owner_password_race_${crypto.randomBytes(4).toString("hex")}_1`;
    await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
      await initDb(":memory:");
      try {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await verifyPasswordRotationFencesSessionIssuance();
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    });
  }
);

/*
 * An owner whose password is in the server's settings (`PDPP_OWNER_PASSWORD`)
 * always has a way in: a one-time code from the server's own command line. The
 * whole walk runs here: sign-in is limited, the owner changes the setting and
 * starts the server again, sign-in is limited again, and the code still works.
 */
const LIMIT = { max: 2, maxLocal: 6 };
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const FIRST = "the first password in the settings";
const SECOND = "the second password in the settings";
const WRONG_CODE = "AAAA-AAAA-AAAA-AAAA-AAAA";
let visitors = 0;

/** `pdpp reset-owner-password` in a process of its own, on the running server's storage. */
function resetCommand(environment: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["--import", "tsx", join(PACKAGE, "cli", "index.ts"), "reset-owner-password"],
      { cwd: PACKAGE, env: { ...process.env, ...environment } },
      (error, stdout, stderr) => (error ? reject(new Error(`${stdout}${stderr}`)) : resolve(stdout))
    );
  });
}

async function walk(t: TestContext, databaseUrl: string | null): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "pdpp-environment-owner-"));
  const dataDirectory = process.env.PDPP_DATA_DIR;
  process.env.PDPP_DATA_DIR = directory;
  const dbPath = databaseUrl ? ":memory:" : join(directory, "owner.sqlite");
  let server: Awaited<ReturnType<typeof startServer>> | null = null;
  const stop = async () => {
    if (server) await closeTestServer(server);
    server = null;
    await closePostgresStorage();
    closeDb();
  };
  t.after(async () => {
    await stop();
    if (dataDirectory === undefined) delete process.env.PDPP_DATA_DIR;
    else process.env.PDPP_DATA_DIR = dataDirectory;
    await rm(directory, { force: true, recursive: true });
  });
  const start = async (password: string) => {
    server = await startServer({
      asPort: 0,
      dbPath,
      ownerAuthLoginRateLimit: LIMIT,
      ownerAuthPassword: password,
      quiet: true,
      rsPort: 0,
      storageBackend: databaseUrl ? "postgres" : "sqlite",
      ...(databaseUrl ? { databaseUrl } : {}),
    });
    return `http://localhost:${server.asPort}`;
  };
  const newBrowser = (asUrl: string, marks: Iterable<readonly [string, string]> = []) => {
    visitors += 1;
    return new Browser(asUrl, `203.0.113.${visitors}`, marks);
  };
  /** Tries from new visitors, until the server refuses one it never saw before. */
  const exhaust = async (attempt: () => Promise<number>) => {
    for (let n = 0; n <= LIMIT.maxLocal; n += 1) if ((await attempt()) === 429) return;
    assert.fail("the total was never used up");
  };

  let asUrl = await start(FIRST);
  const known = newBrowser(asUrl);
  assert.equal(await known.signIn("", FIRST), 302);
  await exhaust(() => newBrowser(asUrl).signIn("", "wrong"));
  assert.equal(await newBrowser(asUrl, known.marks).signIn("", FIRST), 302, "a known browser still signs in");

  // The owner changes the setting and starts the server again. That ends the marks.
  await stop();
  asUrl = await start(SECOND);
  await exhaust(() => newBrowser(asUrl).signIn("", "wrong"));
  assert.equal(await newBrowser(asUrl, known.marks).signIn("", SECOND), 429);
  const recover = async (browser: Browser, recoveryCode: string) => await browser.send("/owner/recover", { recoveryCode });
  await exhaust(async () => (await recover(newBrowser(asUrl), WRONG_CODE)).status);

  const printed = await resetCommand({
    DATABASE_URL: "",
    PDPP_DATABASE_URL: databaseUrl ?? "",
    PDPP_DB_PATH: databaseUrl ? "" : dbPath,
    PDPP_OWNER_PASSWORD: SECOND,
  });
  const code = /One-time code: (\S+)/u.exec(printed)?.[1] ?? "";
  assert.ok(code, printed);

  const owner = newBrowser(asUrl);
  const used = await recover(owner, code);
  assert.equal(used.status, 200);
  assert.deepEqual(used.body, { object: "owner_recovery_sign_in" });
  assert.equal((await owner.send("/owner/sessions")).status, 401, "the code signs nobody in");
  assert.equal(await owner.signIn("", FIRST), 401, "and changes no password");
  assert.equal(await owner.signIn("", SECOND), 302);
  assert.equal(await newBrowser(asUrl).signIn("", SECOND), 429, "control: sign-in is still limited for others");
  assert.equal((await recover(newBrowser(asUrl), code)).status, 429, "a code works once");
}

test("an owner whose password is in the settings signs in with a one-time code while sign-in is limited (SQLite)", { skip: TEST_POSTGRES_URL ? "the PostgreSQL profile runs the PostgreSQL case" : false }, async (t) => {
  await walk(t, null);
});

test("an owner whose password is in the settings signs in with a one-time code while sign-in is limited (PostgreSQL)", { skip: TEST_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async (t) => {
  assert.ok(TEST_POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: TEST_POSTGRES_URL, databaseName: `pdpp_test_environment_owner_${crypto.randomBytes(4).toString("hex")}_1` },
    async (databaseUrl) => await walk(t, databaseUrl)
  );
});
