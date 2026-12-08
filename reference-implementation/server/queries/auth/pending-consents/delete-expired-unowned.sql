-- @terminator: exec
-- Drops requests nobody approved or denied, and no person has taken up, once
-- they are well past expiry, so the unique user_code space and the table do
-- not grow for the life of an install. A request a person has taken up carries
-- their subject_id and goes with that person's purge.
DELETE FROM pending_consents
WHERE status IN ('pending', 'expired')
  AND subject_id IS NULL
  AND expires_at < ?
