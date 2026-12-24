-- @terminator: exec
INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id, instruction_id, accepted_at, effective_at)
SELECT grant_id, subject_id, client_id, ?, ?, ? FROM grants WHERE grant_id = ? AND subject_id = ? AND status = 'revoked'
ON CONFLICT (grant_id) DO UPDATE SET
  instruction_id = COALESCE(instruction_id, excluded.instruction_id),
  accepted_at = COALESCE(accepted_at, excluded.accepted_at),
  effective_at = COALESCE(effective_at, CASE WHEN instruction_id IS NULL THEN excluded.effective_at ELSE ended_at END)
WHERE subject_id = excluded.subject_id AND client_id = excluded.client_id
