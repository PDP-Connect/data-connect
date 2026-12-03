// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";

/** How long after a recorded start attempt began the reference server may still be starting. */
const DEFAULT_STARTUP_DEADLINE_SECONDS = 120;

function startupDeadlineSeconds(): number {
  const configured = Number(process.env.PDPP_REFERENCE_STARTUP_DEADLINE_SECONDS);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_STARTUP_DEADLINE_SECONDS;
}

function readAttemptFile(envName: string): Record<string, unknown> | null {
  const file = process.env[envName]?.trim();
  if (!file) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * True only while a start of the reference server is really in progress. Whatever
 * starts the server records one start attempt (an id and its start time) in
 * PDPP_REFERENCE_START_FILE and, once the server is up, writes the same id to
 * PDPP_REFERENCE_READY_FILE (the Railway core supervisor does both). A start is in
 * progress while the recorded attempt is younger than the start-up deadline and the
 * ready file does not carry that attempt's id. A ready file from an earlier attempt
 * carries another id, so it does not count. With no recorded attempt, an unreadable
 * one, or a ready file path to compare against missing from the environment, nothing
 * is known to be starting: the console never guesses from its own age.
 */
export function referenceIsStarting(now: number = Date.now()): boolean {
  if (!process.env.PDPP_REFERENCE_READY_FILE?.trim()) {
    return false;
  }
  const start = readAttemptFile("PDPP_REFERENCE_START_FILE");
  const attempt = typeof start?.attempt === "string" ? start.attempt : "";
  const startedAt = typeof start?.started_at === "string" ? Date.parse(start.started_at) : Number.NaN;
  if (!attempt || Number.isNaN(startedAt)) {
    return false;
  }
  const ageSeconds = (now - startedAt) / 1000;
  if (!(ageSeconds >= 0 && ageSeconds < startupDeadlineSeconds())) {
    return false;
  }
  return readAttemptFile("PDPP_REFERENCE_READY_FILE")?.attempt !== attempt;
}
