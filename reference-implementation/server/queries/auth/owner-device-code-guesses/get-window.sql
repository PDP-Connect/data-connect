-- @terminator: one
-- The owner's current window and the database's clock (epoch seconds), read inside the transaction that tried
-- to reserve a place: the clock lets a refusal say how long until the window ends.
SELECT window_started_at, reserved, CAST(strftime('%s', 'now') AS INTEGER) AS now
FROM owner_device_code_guesses WHERE owner_subject_id = ?
