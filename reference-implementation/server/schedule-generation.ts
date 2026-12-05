// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Stamped on a browser-surface lease that was still queued when the lease table
 * gained `schedule_generation`. Nothing recorded whether such a lease was a
 * scheduled run or one a person asked for, nor the schedule generation it was
 * admitted under, so it is treated as a scheduled run whose generation can never
 * match: it is refused at promotion, its lease is released, and the next
 * scheduler tick admits the work again.
 */
export const PRE_UPGRADE_SCHEDULE_GENERATION = "pre-upgrade";

/** The lease statuses of a run that has not started its connector yet. */
export const QUEUED_LEASE_STATUSES_SQL = "'waiting_for_browser_surface', 'starting_surface'";

/**
 * The terminal reason of the history row left for a pre-upgrade lease that was
 * refused at promotion (see `PRE_UPGRADE_SCHEDULE_GENERATION`). A person may have
 * asked for that run, and it never started, so this row is its only record.
 */
export const QUEUED_BEFORE_UPGRADE_REASON = "queued_before_upgrade";
