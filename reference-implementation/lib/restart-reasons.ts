// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The reason boot writes on a run whose process ended while it waited for a person's answer. */
export const CUT_WHILE_ASKING_REASON = "controller_terminated_while_awaiting_owner_interaction";

/**
 * The reasons that mean DataConnect's own process ended under a run, not that the source failed. Such a run says
 * nothing about the source.
 *
 * Keyed on the reason, never on the status: these runs are stored as `abandoned` or as `failed`.
 */
export const RESTART_TERMINAL_REASONS: ReadonlySet<string> = new Set([
  "controller_restarted",
  "controller_terminated_before_run_finished",
  CUT_WHILE_ASKING_REASON,
  "orphaned_started_run",
]);
