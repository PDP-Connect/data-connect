-- @terminator: one
-- The owner's current window, read inside the transaction that reserved a place.
SELECT window_started_at, reserved FROM owner_device_code_guesses WHERE owner_subject_id = ?
