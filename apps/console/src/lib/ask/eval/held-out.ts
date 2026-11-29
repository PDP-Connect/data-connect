// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Loader for the sealed held-out set. It reads `*.json` files (one conversation
 * or an array of them) from the one directory named by ASK_HELD_OUT_DIR, checks
 * them with the same validator as the dev set, and returns them. Nothing here
 * logs or returns file contents: failures carry file names and error codes only.
 * The set itself is never written into this repository.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExpectedConversation, type FormatError, validateConversations } from "./turn-format.ts";

export const HELD_OUT_ENV = "ASK_HELD_OUT_DIR";

export type HeldOut =
  /** The variable is unset or empty. Reported as "held-out: not provided". */
  | { status: "absent" }
  | { status: "loaded"; conversations: ExpectedConversation[] }
  /** The variable is set but the directory is unreadable or its files do not validate. */
  | { status: "invalid"; errors: FormatError[] };

export const NOT_PROVIDED = "held-out: not provided";

export function loadHeldOut(env: Readonly<Record<string, string | undefined>> = process.env): HeldOut {
  const dir = env[HELD_OUT_ENV];
  if (!dir) {
    return { status: "absent" };
  }
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort();
  } catch {
    return { errors: [{ code: "directory-unreadable", path: HELD_OUT_ENV }], status: "invalid" };
  }
  if (files.length === 0) {
    return { errors: [{ code: "no-json-files", path: HELD_OUT_ENV }], status: "invalid" };
  }
  const conversations: unknown[] = [];
  const errors: FormatError[] = [];
  for (const file of files) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, file), "utf8"));
      conversations.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    } catch {
      errors.push({ code: "file-unreadable-or-not-json", path: file });
    }
  }
  if (errors.length > 0) {
    return { errors, status: "invalid" };
  }
  const problems = validateConversations(conversations);
  return problems.length > 0
    ? { errors: problems, status: "invalid" }
    : { conversations: conversations as ExpectedConversation[], status: "loaded" };
}

/**
 * What a run does with the result. Absent is non-passing, and a failure where the
 * run requires the set (CI sets ASK_HELD_OUT_REQUIRED=1 along with the directory
 * variable); invalid is a failure everywhere.
 */
export const HELD_OUT_REQUIRED_ENV = "ASK_HELD_OUT_REQUIRED";

export function heldOutVerdict(result: HeldOut, required: boolean): "pass" | "not-provided" | "fail" {
  if (result.status === "invalid") {
    return "fail";
  }
  if (result.status === "absent") {
    return required ? "fail" : "not-provided";
  }
  return "pass";
}
