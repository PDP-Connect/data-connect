-- @terminator: exec
INSERT INTO semantic_search_snapshots(snapshot_id, query_digest, plan_hash, results_json, created_at)
VALUES(?, ?, ?, ?, ?)
