-- @terminator: one
-- The row of an unfinished full pass; `asked_check_revision` is the queue
-- revision that asks for a full check, if one does.
SELECT p.fields_fingerprint, p.model_id, p.dimensions, p.distance_metric,
       p.indexed_identity, p.indexed_through_version, p.cursor_key, p.full_check_revision,
       (SELECT d.revision - d.marks_since_full_check FROM search_index_dirty d
          WHERE d.connector_instance_id = p.connector_instance_id AND d.stream = p.stream
            AND d.needs_full_check <> 0) AS asked_check_revision
FROM semantic_search_backfill_progress p
WHERE p.connector_instance_id = ? AND p.stream = ?
