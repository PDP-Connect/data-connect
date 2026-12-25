// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { refuseRealHomeInTests } from "./real-home-guard.ts";

/**
 * How a program shows that it runs on this computer, under the same account as this server: it leaves its question in a
 * file in the account's own folder, and its request only names the file. Nothing in a request can show this. A tunnel, a
 * proxy and the local network all arrive from this computer's own address, with the names their visitor chose.
 *
 * The question is a fresh random value. The answer signs it, so an answer that somebody passes on from another
 * DataConnect does not fit. The program in `apps/console/claude-extension` does the same as `askFromThisComputer`.
 */
const folder = (): string => path.join(homedir(), ".dataconnect", "claude");
const fileOf = (name: string): string => path.join(folder(), `ask-${name}`);
const NAME = /^[A-Za-z0-9_-]{22}$/u;
const QUESTION = /^[A-Za-z0-9_-]{43}$/u;

/** The question in the file of that name, or null when there is none. */
export async function questionFromThisComputer(name: unknown): Promise<string | null> {
  if (typeof name !== "string" || !NAME.test(name)) return null;
  // Not through a link, and without waiting for what is not a plain file. Windows has neither flag.
  const file = await open(fileOf(name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => null);
  if (!file) return null;
  try {
    const found = await file.stat();
    if (!found.isFile() || found.size !== 43) return null;
    const question = await file.readFile("utf8");
    return QUESTION.test(question) ? question : null;
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

/** Leaves a question for the time of `ask`, which sends its name. */
export async function askFromThisComputer<T>(ask: (name: string) => Promise<T>): Promise<T> {
  const name = randomBytes(16).toString("base64url");
  await mkdir(refuseRealHomeInTests(folder()), { recursive: true, mode: 0o700 });
  await writeFile(fileOf(name), randomBytes(32).toString("base64url"), { flag: "wx", mode: 0o600 });
  try {
    return await ask(name);
  } finally {
    await rm(fileOf(name), { force: true });
  }
}
