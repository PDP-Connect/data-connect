-- @terminator: one
-- The finished mark with its position; `asked_check_revision` is the queue
-- revision that asks for a full check, if one does.
SELECT m.fields_fingerprint, m.model_id, m.dimensions, m.distance_metric,
       m.indexed_identity, m.indexed_through_version, m.full_check_revision,
       (SELECT d.revision - d.marks_since_full_check FROM search_index_dirty d
          WHERE d.connector_instance_id = m.connector_instance_id AND d.stream = m.stream
            AND d.needs_full_check <> 0) AS asked_check_revision
FROM semantic_search_meta m
WHERE m.connector_instance_id = ? AND m.stream = ?
