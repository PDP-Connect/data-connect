// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { StringDecoder } from "node:string_decoder";
import { closeDb, initDb } from "../../server/db.ts";
import { OWNER_PASSWORD_MIN_LENGTH } from "../../server/owner-password-verifier.ts";
import { generateRecoveryCode, hashRecoveryCode } from "../../server/owner-recovery-code.ts";
import { AdminResetRefusedError, giveAdminRecoveryCode, resetAdminPassword } from "../../server/people-admin-reset.ts";
import { OWNER_SESSION_DEFAULT_SUBJECT_ID } from "../../server/owner-session.ts";
import { closePostgresStorage, initPostgresStorage, resolveStorageBackend } from "../../server/postgres-storage.ts";
import { createOwnerPasswordVerifierStore } from "../../server/stores/owner-password-verifier-store.ts";
import { declareOwnerOperation } from "../../server/postgres-test-database-guard.ts";
import { createPeopleStore } from "../../server/stores/people-store.ts";

let pendingSecretInput = "";

function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
    throw new Error(
      "Run reset-owner-password in an interactive terminal so passwords are not passed in arguments or environment variables."
    );
  }
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const decoder = new StringDecoder("utf8");
    let onData: (chunk: Buffer) => void = () => undefined;
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    const restore = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
    };
    const takeLine = () => {
      const boundary = pendingSecretInput.search(/[\r\n]/u);
      if (boundary < 0) return null;
      const line = Array.from(pendingSecretInput.slice(0, boundary)).reduce((value, character) => {
        if (character === "\u007f" || character === "\b") return value.slice(0, -1);
        return value + character;
      }, "");
      const terminator = pendingSecretInput[boundary];
      pendingSecretInput = pendingSecretInput.slice(boundary + 1);
      if (terminator === "\r" && pendingSecretInput.startsWith("\n")) pendingSecretInput = pendingSecretInput.slice(1);
      return line;
    };
    const finishLine = (line: string) => {
      restore();
      resolve(line);
    };
    const bufferedLine = takeLine();
    if (bufferedLine !== null) {
      finishLine(bufferedLine);
      return;
    }
    onData = (chunk: Buffer) => {
      pendingSecretInput += decoder.write(chunk);
      if (pendingSecretInput.includes("\u0003")) {
        pendingSecretInput = "";
        restore();
        reject(new Error("Password reset cancelled."));
        return;
      }
      const line = takeLine();
      if (line !== null) finishLine(line);
    };
    stdin.on("data", onData);
  });
}

interface ResetSelector {
  readonly newSignInName: string | undefined;
  readonly personId: string | undefined;
  readonly signInName: string | undefined;
}

/** `[<sign-in-name>] [--person <person-id>] [--new-sign-in-name <name>]`: who to reset, and the name to give an admin who has none. */
export function parseResetArguments(args: readonly string[]): ResetSelector {
  let signInName: string | undefined;
  let personId: string | undefined;
  let newSignInName: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--person" || arg === "--new-sign-in-name") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
      if (arg === "--person") personId = value;
      else newSignInName = value;
      index += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option ${arg}.`);
    } else if (signInName === undefined) {
      signInName = arg;
    } else {
      throw new Error("Pass one sign-in name at most.");
    }
  }
  if (signInName !== undefined && personId !== undefined) throw new Error("Pass a sign-in name or --person, not both.");
  return { newSignInName, personId, signInName };
}

/**
 * Reset an admin's sign-in from the server. A sign-in name or --person is needed once several people share the install.
 * An environment password stays the install's first admin's authority (the server checks it for that person only), so
 * for that admin the command sets no password while one is set: it prints a one-time code for the sign-in page. Any
 * other admin is reset as usual.
 */
export async function resetOwnerPassword(args: readonly string[] = []): Promise<void> {
  const { newSignInName, personId, signInName } = parseResetArguments(args);
  const environmentPassword = typeof process.env.PDPP_OWNER_PASSWORD === "string" && process.env.PDPP_OWNER_PASSWORD.length > 0;

  const backend = resolveStorageBackend();
  const sqlitePath = process.env.PDPP_DB_PATH || process.env.DB_PATH;
  if (backend.backend === "sqlite" && (!sqlitePath || sqlitePath === ":memory:")) {
    throw new Error("Set PDPP_DB_PATH (or DB_PATH) to the durable SQLite database used by the running server.");
  }

  try {
    declareOwnerOperation("reset-owner-password");
    await initDb(backend.backend === "postgres" ? ":memory:" : (sqlitePath as string));
    await initPostgresStorage(backend.backend === "postgres" ? backend : null);
    const people = createPeopleStore();
    // The install's owner is the subject it was adopted with, even if the
    // configuration names another one: this command is how an admin gets back
    // in, so it must not depend on the configuration being right.
    const subjectId =
      (await people.readAdoptedSubject()) ||
      process.env.PDPP_OWNER_SUBJECT_ID ||
      OWNER_SESSION_DEFAULT_SUBJECT_ID;
    const passwordStore = createOwnerPasswordVerifierStore(subjectId);
    if (!passwordStore.isDurable()) throw new Error("The configured owner password store is not durable.");
    await people.adoptInstallOwner(subjectId);
    if (!signInName && !personId && (await people.count()) > 1) {
      const unnamed = (await people.list()).filter(
        (person) => person.isAdmin && person.signInName === null && person.removedAt === null && person.pausedAt === null,
      );
      throw new Error(
        `Several people share this install. Pass the admin's sign-in name, or --person <person-id> for an admin who has none.${
          unnamed.length > 0 ? ` Admins with no sign-in name: ${unnamed.map((person) => `${person.name} (${person.personId})`).join(", ")}.` : ""
        }`
      );
    }
    // Who is being reset is settled before anything is asked: by person id (an admin with no sign-in name), by sign-in
    // name, or the install's first admin.
    const target = personId
      ? (await people.list()).find((candidate) => candidate.personId === personId.trim())
      : signInName
        ? await people.findBySignInName(signInName.trim().toLowerCase())
        : await people.findBySubject(subjectId);
    if (!target) throw new AdminResetRefusedError("unknown_person");
    if (environmentPassword && target.subjectId === subjectId) {
      if (newSignInName !== undefined) throw new Error("--new-sign-in-name is only for an admin whose password this command sets.");
      const oneTimeCode = generateRecoveryCode();
      await giveAdminRecoveryCode(people, target, hashRecoveryCode(oneTimeCode));
      process.stdout.write(
        "PDPP_OWNER_PASSWORD is set, so the password stays the one in the server's settings.\n" +
          `One-time code: ${oneTimeCode}\n` +
          "If the sign-in page says there were too many attempts, open /owner/recover on this server, enter the code, then sign in with that password.\n"
      );
      return;
    }
    if (!signInName && !personId && !(await passwordStore.read()))
      throw new Error("No app-managed owner password exists. Claim the install at /setup first.");

    const password = await readSecret("New owner password: ");
    const confirmation = await readSecret("Confirm new owner password: ");
    if (password !== confirmation) throw new Error("Passwords do not match.");
    if (Array.from(password).length < OWNER_PASSWORD_MIN_LENGTH) {
      throw new Error(`Owner passwords must be at least ${OWNER_PASSWORD_MIN_LENGTH} characters long.`);
    }

    const recoveryCode = generateRecoveryCode();
    await resetAdminPassword({
      installOwnerSubjectId: subjectId,
      newPassword: password,
      passwordStore,
      people,
      person: target,
      newRecoveryCodeHash: hashRecoveryCode(recoveryCode),
      newSignInName,
    });
    process.stdout.write(
      "Owner password reset. All browser sessions and owner tokens were signed out.\n" +
        `New recovery code: ${recoveryCode}\n` +
        "Keep it. It replaces the one you had, and it is not shown again.\n"
    );
  } finally {
    closeDb();
    await closePostgresStorage();
  }
}
