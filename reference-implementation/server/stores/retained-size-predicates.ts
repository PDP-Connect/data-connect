// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An owned connection that holds nothing and has no size row yet. Its size is a known 0 without any pass: the People
 * size counts it so, and `measureEmptyConnections` writes that zero when a pass runs. Over `connector_instances ci`.
 */
export const EMPTY_UNMEASURED_CONNECTION_SQL = `ci.owner_subject_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM retained_size_connection r WHERE r.connector_instance_id = ci.connector_instance_id)
        AND NOT EXISTS (SELECT 1 FROM records WHERE connector_instance_id = ci.connector_instance_id)
        AND NOT EXISTS (SELECT 1 FROM record_changes WHERE connector_instance_id = ci.connector_instance_id)
        AND NOT EXISTS (SELECT 1 FROM blob_bindings WHERE connector_instance_id = ci.connector_instance_id)
        AND NOT EXISTS (SELECT 1 FROM record_rejections WHERE connector_instance_id = ci.connector_instance_id)`;
