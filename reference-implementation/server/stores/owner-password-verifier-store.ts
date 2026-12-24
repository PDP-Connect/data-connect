// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { getDb } from "../db.ts";
import type { OwnerPasswordVerifier } from "../owner-password-verifier.ts";
import { OWNER_SESSION_DEFAULT_SUBJECT_ID } from "../owner-session-constants.ts";
import { ACTIVE_ADMIN, createPeopleStore, type FenceTransaction, isUniqueViolation, newPersonId, type PersonRecord } from "./people-store.ts";
import { createOwnerPasswordVerifier, parseOwnerPasswordVerifier } from "../owner-password-verifier.ts";
import {
  isPostgresStorageBackend,
  postgresQuery,
  type PostgresTransactionClient,
  withPostgresTransaction,
} from "../postgres-storage.ts";

export async function lockOwnerPasswordVerifierRevision(client: PostgresTransactionClient): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('pdpp_owner_password_verifier_revision', 0))");
}

/**
 * Password verifiers, one per person, kept in `people.verifier_json` and
 * addressed by the person's subject. `read`, `write` and `writeIfMissing`
 * address the install owner (person #1); `readVersioned` and
 * `writeAndRevokeAccess` take the subject of whoever is signing in or changing
 * their password. The revision is a hash of the stored verifier, so a sign-in
 * or approval that started before a password change fails once it changes.
 */
export class SignInNameTakenError extends Error {
  constructor() {
    super("That sign-in name is taken.");
    this.name = "SignInNameTakenError";
  }
}

/**
 * What a password set through the sign-in service rests on (a first password, or a new one for someone who forgot
 * theirs), checked in the transaction that writes it, with these tables locked so what it saw cannot change before
 * the write. `check` returns why the write must not happen, or null to go ahead.
 */
export interface FirstPasswordFence {
  /** The signed-in person the first password is for: the write is made for this person and no one else. */
  readonly person: PersonRecord;
  readonly lockTables: readonly string[];
  check: (tx: FenceTransaction) => Promise<string | null>;
  /**
   * Asked with no wait, after every read and just before the first write: why the write must not happen now, or
   * null. `check`'s answer can run out while the write's own reads wait (a deadline passes, a session ends).
   */
  stillCurrent: () => string | null;
}

/** The fence refused the password. Nothing was written: not the name, the verifier, the sessions or the tokens. */
export class FirstPasswordFenceError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`The first password was not written: ${reason}.`);
    this.name = "FirstPasswordFenceError";
    this.reason = reason;
  }
}

export interface OwnerPasswordVerifierStore {
  isDurable: () => boolean;
  read: () => Promise<OwnerPasswordVerifier | null>;
  readVersioned: (subjectId?: string) => Promise<{ verifier: OwnerPasswordVerifier; revision: string } | null>;
  write: (verifier: OwnerPasswordVerifier) => Promise<void>;
  /** The owner's first password kept here. It ends a one-time code given while the server's settings held the password. */
  writeIfMissing: (verifier: OwnerPasswordVerifier) => Promise<boolean>;
  writeAndRevokeAccess: (
    verifier: OwnerPasswordVerifier,
    subjectId: string,
    keepSessionIdHash?: string | null,
    expectedRevision?: string,
    /** The person has no password yet (they only ever signed in with a provider): give them their first one. */
    firstPassword?: boolean,
    /**
     * With a first password: the sign-in name the person did not have, written in the same step. A name someone
     * else holds throws `SignInNameTakenError` and writes nothing, not even the password.
     */
    signInName?: string,
    /**
     * Re-checked inside the write; a refusal throws `FirstPasswordFenceError` and writes nothing. Given with a first
     * password, or with `expectedRevision` to replace the password the person had when the proof began.
     */
    fence?: FirstPasswordFence
  ) => Promise<boolean>;
  /**
   * The server's own way back in for an admin (people-admin-reset.ts). The write is made only while the person is
   * still an active admin, checked in the same transaction as the write, so a person demoted, paused or removed
   * after the command chose them is neither given a password or name nor signed out. The person's other sessions
   * and owner tokens end with the write. `firstPassword` says whether they have no password yet; `signInName` is
   * given to a person who has none.
   */
  resetAdminCredential: (input: {
    readonly person: PersonRecord;
    readonly verifier: OwnerPasswordVerifier;
    readonly firstPassword: boolean;
    /** The revision of the password the reset was decided on (`readPersonVerifierRevision`); null when they had none. */
    readonly expectedRevision: string | null;
    readonly signInName?: string | undefined;
    /** Replaces the person's recovery code, in the same write as the password. */
    readonly recoveryCodeHash?: string | undefined;
  }) => Promise<"written" | "changed" | "sign_in_name_taken">;
}

/** Set an app-managed owner password without persisting its plaintext. */
export async function setOwnerPassword(
  store: OwnerPasswordVerifierStore,
  password: string
): Promise<OwnerPasswordVerifier> {
  const verifier = await createOwnerPasswordVerifier(password);
  await store.write(verifier);
  return verifier;
}

interface VerifierRow {
  verifier_json: string;
}

interface SignInStateRow extends VerifierRow {
  known_browser_revision: number | string;
}

export function ownerPasswordVerifierRevision(serializedVerifier: string): string {
  return createHash("sha256").update(serializedVerifier).digest("base64url");
}

const TRAILING_NEWLINE_PATTERN = /\r?\n$/u;

function withDurableSqliteWrite<T>(write: (database: ReturnType<typeof getDb>) => T): T {
  const database = getDb();
  const previousSynchronous = database.pragma("synchronous", { simple: true });
  if (typeof previousSynchronous !== "number") {
    throw new Error("Unable to read SQLite synchronous mode before owner password write.");
  }
  if (previousSynchronous !== 2) {
    database.pragma("synchronous = FULL");
  }
  try {
    return write(database);
  } finally {
    if (previousSynchronous !== 2) {
      database.pragma(`synchronous = ${previousSynchronous}`);
    }
  }
}

/**
 * A first password written under a fence: the tables are locked, `fence.check` reads what the write rests on, and
 * only then the password (with the sign-in name, when given) is written and the person's other sessions and tokens
 * end, all in one transaction. A refusal throws and leaves everything as it was. The conditional `UPDATE` is the
 * same as the unfenced writer's: it holds only while the person has no password (and no sign-in name, when one is
 * given), and a name someone else holds throws `SignInNameTakenError`.
 */
async function writePasswordUnderFence(input: {
  serialized: string;
  keepSessionIdHash: string | null;
  signInName: string | undefined;
  fence: FirstPasswordFence;
  now: number;
  /** Replace the password with this revision; undefined gives a first password to someone with none. */
  expectedRevision: string | undefined;
}): Promise<boolean> {
  const { serialized, keepSessionIdHash, signInName, fence, now, expectedRevision } = input;
  const { subjectId } = fence.person;
  const run = () =>
    createPeopleStore().withPeopleWriteFence(fence.lockTables, async (tx) => {
      if (isPostgresStorageBackend()) await tx.exec("SET LOCAL synchronous_commit = on");
      const refused = await fence.check(tx);
      if (refused !== null) throw new FirstPasswordFenceError(refused);
      if (expectedRevision !== undefined) {
        // A password changed since the proof began (by its owner, a recovery code or an admin) is not replaced.
        const [current] = await tx.query<VerifierRow>(
          "SELECT verifier_json FROM people WHERE subject_id = ? AND verifier_json IS NOT NULL",
          [subjectId]
        );
        if (!current || ownerPasswordVerifierRevision(current.verifier_json) !== expectedRevision) return false;
      }
      const ranOut = fence.stillCurrent();
      if (ranOut !== null) throw new FirstPasswordFenceError(ranOut);
      let changed: number;
      try {
        changed =
          signInName === undefined
            ? await tx.exec(
                `UPDATE people SET verifier_json = ? WHERE subject_id = ? AND verifier_json ${expectedRevision === undefined ? "IS NULL" : "IS NOT NULL"}`,
                [serialized, subjectId]
              )
            : await tx.exec(
                "UPDATE people SET verifier_json = ?, sign_in_name = ? WHERE subject_id = ? AND verifier_json IS NULL AND sign_in_name IS NULL",
                [serialized, signInName.toLowerCase(), subjectId]
              );
      } catch (error) {
        throw signInName !== undefined && isUniqueViolation(error) ? new SignInNameTakenError() : error;
      }
      if (changed !== 1) return false;
      await tx.exec(
        `UPDATE owner_sessions SET revoked_at = ?
          WHERE subject_id = ? AND revoked_at IS NULL AND (CAST(? AS text) IS NULL OR id_hash <> ?)`,
        [now, subjectId, keepSessionIdHash, keepSessionIdHash]
      );
      await tx.exec(
        `UPDATE tokens SET revoked = ${isPostgresStorageBackend() ? "TRUE" : "1"}
          WHERE subject_id = ? AND token_kind = 'owner' AND revoked = ${isPostgresStorageBackend() ? "FALSE" : "0"}`,
        [subjectId]
      );
      return true;
    });
  if (isPostgresStorageBackend()) return await run();
  const database = getDb();
  const previousSynchronous = database.pragma("synchronous", { simple: true });
  if (typeof previousSynchronous !== "number") {
    throw new Error("Unable to read SQLite synchronous mode before owner password write.");
  }
  if (previousSynchronous !== 2) database.pragma("synchronous = FULL");
  try {
    return await run();
  } finally {
    if (previousSynchronous !== 2) database.pragma(`synchronous = ${previousSynchronous}`);
  }
}

function revisionOf(row: VerifierRow): string | null {
  return row.verifier_json ? ownerPasswordVerifierRevision(row.verifier_json) : null;
}

/** The verifier revision the sign-in fence compares against; null when the person has none. */
export async function readPersonVerifierRevision(subjectId: string): Promise<string | null> {
  const row = isPostgresStorageBackend()
    ? (
        await postgresQuery<VerifierRow>("SELECT verifier_json FROM people WHERE subject_id = $1", [subjectId])
      ).rows[0]
    : getDb().prepare("SELECT verifier_json FROM people WHERE subject_id = ?").get<VerifierRow>(subjectId);
  return row ? revisionOf(row) : null;
}

/** The person a sign-in is for, as the people store gave them. */
export type SignInPerson = Pick<PersonRecord, "subjectId">;

/**
 * What a person's sign-ins are bound to: their stored password, and how often they signed browsers out. For nobody
 * (null) it does the same read and finds nothing, so both take the same time.
 */
export async function readPersonSignInState(
  person: SignInPerson | null
): Promise<{ readonly knownBrowserRevision: number; readonly verifierRevision: string | null }> {
  const subjectId = person?.subjectId ?? "";
  const columns = "SELECT verifier_json, known_browser_revision FROM people WHERE subject_id =";
  const row = isPostgresStorageBackend()
    ? (await postgresQuery<SignInStateRow>(`${columns} $1`, [subjectId])).rows[0]
    : getDb().prepare(`${columns} ?`).get<SignInStateRow>(subjectId);
  return {
    knownBrowserRevision: Number(row?.known_browser_revision ?? 0),
    verifierRevision: row ? revisionOf(row) : null,
  };
}

export function createOwnerPasswordVerifierStore(
  ownerSubjectId: string = OWNER_SESSION_DEFAULT_SUBJECT_ID
): OwnerPasswordVerifierStore {
  return {
    isDurable(): boolean {
      if (isPostgresStorageBackend()) {
        return true;
      }
      const mainDatabase = getDb()
        .prepare("PRAGMA database_list")
        .all<{ name: string; file: string }>()
        .find((database) => database.name === "main");
      return Boolean(mainDatabase?.file);
    },
    async read(): Promise<OwnerPasswordVerifier | null> {
      return (await this.readVersioned())?.verifier ?? null;
    },
    async readVersioned(
      subjectId = ownerSubjectId
    ): Promise<{ verifier: OwnerPasswordVerifier; revision: string } | null> {
      const row = isPostgresStorageBackend()
        ? (
            await postgresQuery<VerifierRow>(
              "SELECT verifier_json FROM people WHERE subject_id = $1 AND verifier_json IS NOT NULL",
              [subjectId]
            )
          ).rows[0]
        : getDb()
            .prepare("SELECT verifier_json FROM people WHERE subject_id = ? AND verifier_json IS NOT NULL")
            .get<VerifierRow>(subjectId);
      if (!row) {
        return null;
      }
      let value: unknown;
      try {
        value = JSON.parse(row.verifier_json);
      } catch (error) {
        throw new Error("Stored owner password verifier is malformed.", { cause: error });
      }
      return {
        revision: ownerPasswordVerifierRevision(row.verifier_json),
        verifier: parseOwnerPasswordVerifier(value),
      };
    },
    async write(verifier): Promise<void> {
      const serialized = JSON.stringify(parseOwnerPasswordVerifier(verifier));
      const now = Math.floor(Date.now() / 1000);
      if (isPostgresStorageBackend()) {
        return await withPostgresTransaction(async (client) => {
          await lockOwnerPasswordVerifierRevision(client);
          await client.query("SET LOCAL synchronous_commit = on");
          await client.query(
            `INSERT INTO people(person_id, subject_id, name, verifier_json, is_admin, created_at)
             VALUES($1, $2, 'Admin', $3, 1, $4)
             ON CONFLICT(subject_id) DO UPDATE SET verifier_json = EXCLUDED.verifier_json`,
            [newPersonId(), ownerSubjectId, serialized, now]
          );
        });
      }
      withDurableSqliteWrite((database) =>
        database
          .transaction(() => {
            database
              .prepare(
                `INSERT INTO people(person_id, subject_id, name, verifier_json, is_admin, created_at)
             VALUES(?, ?, 'Admin', ?, 1, ?)
             ON CONFLICT(subject_id) DO UPDATE SET verifier_json = excluded.verifier_json`
              )
              .run(newPersonId(), ownerSubjectId, serialized, now);
          })
          .immediate()
      );
    },
    async writeIfMissing(verifier): Promise<boolean> {
      const serialized = JSON.stringify(parseOwnerPasswordVerifier(verifier));
      const now = Math.floor(Date.now() / 1000);
      if (isPostgresStorageBackend()) {
        return await withPostgresTransaction(async (client) => {
          await lockOwnerPasswordVerifierRevision(client);
          await client.query("SET LOCAL synchronous_commit = on");
          const result = await client.query(
            `INSERT INTO people(person_id, subject_id, name, verifier_json, is_admin, created_at)
             VALUES($1, $2, 'Admin', $3, 1, $4)
             ON CONFLICT(subject_id) DO UPDATE SET verifier_json = EXCLUDED.verifier_json, recovery_code_hash = NULL
               WHERE people.verifier_json IS NULL`,
            [newPersonId(), ownerSubjectId, serialized, now]
          );
          return (result.rowCount ?? 0) === 1;
        });
      }
      return withDurableSqliteWrite(
        (database) =>
          database
            .prepare(
              `INSERT INTO people(person_id, subject_id, name, verifier_json, is_admin, created_at)
           VALUES(?, ?, 'Admin', ?, 1, ?)
           ON CONFLICT(subject_id) DO UPDATE SET verifier_json = excluded.verifier_json, recovery_code_hash = NULL
             WHERE people.verifier_json IS NULL`
            )
            .run(newPersonId(), ownerSubjectId, serialized, now).changes === 1
      );
    },
    async writeAndRevokeAccess(verifier, subjectId, keepSessionIdHash = null, expectedRevision, firstPassword = false, signInName, fence): Promise<boolean> {
      if (signInName !== undefined && !firstPassword) throw new Error("A sign-in name is only given with a first password.");
      if (fence !== undefined && firstPassword === (expectedRevision !== undefined)) {
        throw new Error("A fence is given with a first password, or with the revision of the password it replaces.");
      }
      const verifierState = firstPassword ? "IS NULL" : "IS NOT NULL";
      const serialized = JSON.stringify(parseOwnerPasswordVerifier(verifier));
      const now = Math.floor(Date.now() / 1000);
      if (fence) {
        if (fence.person.subjectId !== subjectId) throw new Error("The fence checks a different person than the one written.");
        return await writePasswordUnderFence({ serialized, keepSessionIdHash, signInName, fence, now, expectedRevision });
      }
      if (isPostgresStorageBackend()) {
        return await withPostgresTransaction(async (client) => {
          await lockOwnerPasswordVerifierRevision(client);
          await client.query("SET LOCAL synchronous_commit = on");
          if (expectedRevision !== undefined) {
            const current = (
              await client.query<VerifierRow>(
                "SELECT verifier_json FROM people WHERE subject_id = $1 AND verifier_json IS NOT NULL FOR UPDATE",
                [subjectId]
              )
            ).rows[0];
            if (!current || ownerPasswordVerifierRevision(current.verifier_json) !== expectedRevision) return false;
          }
          // The name is written by the same statement as the password: the name taken, or the person already named
          // or already holding a password, leaves both unwritten.
          const update = await client
            .query(
              signInName === undefined
                ? `UPDATE people SET verifier_json = $1 WHERE subject_id = $2 AND verifier_json ${verifierState} RETURNING person_id`
                : `UPDATE people SET verifier_json = $1, sign_in_name = $3 WHERE subject_id = $2 AND verifier_json IS NULL AND sign_in_name IS NULL RETURNING person_id`,
              signInName === undefined ? [serialized, subjectId] : [serialized, subjectId, signInName.toLowerCase()]
            )
            .catch((error: unknown) => {
              throw signInName !== undefined && isUniqueViolation(error) ? new SignInNameTakenError() : error;
            });
          if (update.rows.length !== 1) {
            if (firstPassword) return false;
            throw new Error("App-managed owner password verifier is missing.");
          }
          await client.query(
            `UPDATE owner_sessions
                SET revoked_at = $1
              WHERE subject_id = $2 AND revoked_at IS NULL
                AND ($3::text IS NULL OR id_hash <> $3)`,
            [now, subjectId, keepSessionIdHash]
          );
          await client.query(
            "UPDATE tokens SET revoked = TRUE WHERE subject_id = $1 AND token_kind = 'owner' AND revoked = FALSE",
            [subjectId]
          );
          return true;
        });
      }
      return withDurableSqliteWrite((database) =>
        database
          .transaction(() => {
            if (expectedRevision !== undefined) {
              const current = database
                .prepare("SELECT verifier_json FROM people WHERE subject_id = ? AND verifier_json IS NOT NULL")
                .get<VerifierRow>(subjectId);
              if (!current || ownerPasswordVerifierRevision(current.verifier_json) !== expectedRevision) return false;
            }
            let update: { changes: number | bigint };
            try {
              update =
                signInName === undefined
                  ? database
                      .prepare(`UPDATE people SET verifier_json = ? WHERE subject_id = ? AND verifier_json ${verifierState}`)
                      .run(serialized, subjectId)
                  : database
                      .prepare("UPDATE people SET verifier_json = ?, sign_in_name = ? WHERE subject_id = ? AND verifier_json IS NULL AND sign_in_name IS NULL")
                      .run(serialized, signInName.toLowerCase(), subjectId);
            } catch (error) {
              throw signInName !== undefined && isUniqueViolation(error) ? new SignInNameTakenError() : error;
            }
            if (update.changes !== 1) {
              if (firstPassword) return false;
              throw new Error("App-managed owner password verifier is missing.");
            }
            database
              .prepare(
                `UPDATE owner_sessions SET revoked_at = ?
                  WHERE subject_id = ? AND revoked_at IS NULL AND (? IS NULL OR id_hash <> ?)`
              )
              .run(now, subjectId, keepSessionIdHash, keepSessionIdHash);
            database
              .prepare("UPDATE tokens SET revoked = 1 WHERE subject_id = ? AND token_kind = 'owner' AND revoked = 0")
              .run(subjectId);
            return true;
          })
          .immediate()
      );
    },
    async resetAdminCredential({ person, verifier, firstPassword, expectedRevision, signInName, recoveryCodeHash = null }): Promise<"written" | "changed" | "sign_in_name_taken"> {
      const serialized = JSON.stringify(parseOwnerPasswordVerifier(verifier));
      const now = Math.floor(Date.now() / 1000);
      const verifierState = firstPassword ? "IS NULL" : "IS NOT NULL";
      const name = signInName === undefined ? null : signInName.toLowerCase();
      try {
        if (isPostgresStorageBackend()) {
          return await withPostgresTransaction(async (client) => {
            await lockOwnerPasswordVerifierRevision(client);
            await client.query("SET LOCAL synchronous_commit = on");
            // A password changed since the reset was decided (the person changed it themself) is not overwritten.
            const current = (
              await client.query<VerifierRow>("SELECT verifier_json FROM people WHERE subject_id = $1 FOR UPDATE", [person.subjectId])
            ).rows[0];
            if (!current || revisionOf(current) !== expectedRevision) return "changed" as const;
            const update = await client.query(
              `UPDATE people SET verifier_json = $1, sign_in_name = COALESCE(sign_in_name, $3), recovery_code_hash = COALESCE($4, recovery_code_hash)
               WHERE subject_id = $2 AND ${ACTIVE_ADMIN} AND verifier_json ${verifierState} RETURNING person_id`,
              [serialized, person.subjectId, name, recoveryCodeHash]
            );
            if (update.rows.length !== 1) return "changed" as const;
            await client.query(
              "UPDATE owner_sessions SET revoked_at = $1 WHERE subject_id = $2 AND revoked_at IS NULL",
              [now, person.subjectId]
            );
            await client.query(
              "UPDATE tokens SET revoked = TRUE WHERE subject_id = $1 AND token_kind = 'owner' AND revoked = FALSE",
              [person.subjectId]
            );
            return "written" as const;
          });
        }
        return withDurableSqliteWrite((database) =>
          database
            .transaction((): "written" | "changed" => {
              const current = database
                .prepare("SELECT verifier_json FROM people WHERE subject_id = ?")
                .get<VerifierRow>(person.subjectId);
              if (!current || revisionOf(current) !== expectedRevision) return "changed";
              const update = database
                .prepare(
                  `UPDATE people SET verifier_json = ?, sign_in_name = COALESCE(sign_in_name, ?), recovery_code_hash = COALESCE(?, recovery_code_hash)
                   WHERE subject_id = ? AND ${ACTIVE_ADMIN} AND verifier_json ${verifierState}`
                )
                .run(serialized, name, recoveryCodeHash, person.subjectId);
              if (update.changes !== 1) return "changed";
              database
                .prepare("UPDATE owner_sessions SET revoked_at = ? WHERE subject_id = ? AND revoked_at IS NULL")
                .run(now, person.subjectId);
              database
                .prepare("UPDATE tokens SET revoked = 1 WHERE subject_id = ? AND token_kind = 'owner' AND revoked = 0")
                .run(person.subjectId);
              return "written";
            })
            .immediate()
        );
      } catch (error) {
        if (name !== null && isUniqueViolation(error)) return "sign_in_name_taken";
        throw error;
      }
    },
  };
}

/** Import and remove the old first-boot plaintext file only after the DB row is readable. */
export async function importLegacyOwnerPasswordFile(
  filePath: string,
  store: OwnerPasswordVerifierStore,
  createVerifier: (password: string) => Promise<OwnerPasswordVerifier>
): Promise<{ imported: boolean; verifier: OwnerPasswordVerifier | null }> {
  if (!store.isDurable()) {
    return { imported: false, verifier: null };
  }

  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { imported: false, verifier: await store.read() };
    }
    throw new Error("Unable to read the legacy owner password file.", { cause: error });
  }

  // The old first-boot writer emitted a trailing newline. Preserve all other
  // characters because they may be part of the generated password.
  const password = raw.replace(TRAILING_NEWLINE_PATTERN, "");
  if (!password) {
    throw new Error("The legacy owner password file is empty.");
  }

  const existing = await store.read();
  let imported = false;
  if (!existing) {
    const verifier = await createVerifier(password);
    imported = await store.writeIfMissing(verifier);
  }
  const confirmed = await store.read();
  if (!confirmed) {
    throw new Error("Legacy owner password import did not persist.");
  }
  try {
    await unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("Unable to remove the legacy owner password file after import.", { cause: error });
    }
  }
  return { imported, verifier: confirmed };
}
