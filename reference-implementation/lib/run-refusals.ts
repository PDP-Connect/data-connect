// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The stored reason of a run that DataConnect refused to start because the installed code was in flux (an update that
 * was cut short had not been settled yet). The run history keeps it as the run's terminal reason, so a reader of the
 * run tables can tell this refusal from a connector that failed: it says nothing for or against a version.
 */
export const RUN_REFUSED_BEFORE_LAUNCH = "refused_before_launch";

/** The error code a launch guard throws for such a refusal; the controller turns it into the stored reason above. */
export const RUN_REFUSED_BEFORE_LAUNCH_CODE = "run_refused_before_launch";

/** The admitted implementation was replaced before launch; no code ran on either version. */
export const RUN_IMPLEMENTATION_CHANGED_BEFORE_LAUNCH = "implementation_changed_before_launch";
