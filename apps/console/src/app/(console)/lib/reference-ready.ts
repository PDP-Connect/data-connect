// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { existsSync } from "node:fs";

/** How long after the console process starts the reference server may still be starting. */
const DEFAULT_STARTUP_DEADLINE_SECONDS = 120;

/**
 * False while the reference server's supervisor has not yet written its ready file,
 * which is how a deployment says the server is still starting. With no ready file
 * configured there is no such signal, so the server counts as started.
 */
function referenceHasStarted(): boolean {
  const readyFile = process.env.PDPP_REFERENCE_READY_FILE?.trim();
  return !readyFile || existsSync(readyFile);
}

function startupDeadlineSeconds(): number {
  const configured = Number(process.env.PDPP_REFERENCE_STARTUP_DEADLINE_SECONDS);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_STARTUP_DEADLINE_SECONDS;
}

/**
 * True only while start-up is really in progress: the ready file is missing and the
 * console process is younger than the start-up deadline. The supervisor starts the
 * console and the reference server together and clears the ready file first, so
 * the console's own age is the age of this start-up. Past the deadline a missing
 * ready file means the server failed to come up, not that it is still starting.
 */
export function referenceIsStarting(): boolean {
  return !referenceHasStarted() && process.uptime() < startupDeadlineSeconds();
}
