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
