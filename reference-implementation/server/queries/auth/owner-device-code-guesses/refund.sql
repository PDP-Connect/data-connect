-- @terminator: exec
-- Give one place back, only within the window it was taken in and only while a place is held.
-- Binds: owner_subject_id, window_started_at.
UPDATE owner_device_code_guesses
SET reserved = reserved - 1
WHERE owner_subject_id = ? AND window_started_at = ? AND reserved > 0
