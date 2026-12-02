// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Only the bound terminal run and acknowledged storage can prove an import.
export const SUCCESSFUL_IMPORT = `rh.status IN ('succeeded', 'succeeded_with_gaps')
    AND rh.completed_at IS NOT NULL AND ab.accepted_count > 0`;
export const IMPORTED_MANUAL_SET = `EXISTS (
  SELECT 1 FROM run_history rh JOIN acquisition_batches ab ON ab.batch_id = manual_import_sets.set_id
   WHERE rh.run_id = manual_import_sets.run_id
     AND rh.connector_instance_id = manual_import_sets.connection_id AND ${SUCCESSFUL_IMPORT}
)`;

// Before attachment the publisher owns the claim. After run reservation the
// runner owns it, including the interval before the run history row exists.
export const MANUAL_IMPORT_SET_IN_FLIGHT = `(
  connection_id IS NULL OR (run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM run_history rh
    WHERE rh.run_id = manual_import_sets.run_id
      AND rh.connector_instance_id = manual_import_sets.connection_id
      AND rh.completed_at IS NOT NULL
  ))
)`;

export function manualImportSetRenameRankSql(): string {
  return `CASE
    WHEN ${MANUAL_IMPORT_SET_IN_FLIGHT} THEN 0
    WHEN ${IMPORTED_MANUAL_SET} THEN 1
    WHEN run_id IS NULL THEN 2
    ELSE 3
  END`;
}
