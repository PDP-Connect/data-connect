-- @terminator: exec
-- Take one place in an owner's code-guess window, in one conditional upsert. The row changes only when the
-- window has ended (a new window starts at one) or places remain; otherwise nothing changes and the caller
-- reads the zero change count as "refused". The statement's own clock is used for every comparison, so the
-- window is judged at write time and every server process shares the database's clock.
-- Binds: owner_subject_id, window_seconds, window_seconds, window_seconds, limit.
INSERT INTO owner_device_code_guesses AS g (owner_subject_id, window_started_at, reserved)
VALUES (?, CAST(strftime('%s', 'now') AS INTEGER), 1)
ON CONFLICT (owner_subject_id) DO UPDATE SET
  reserved = CASE WHEN g.window_started_at <= excluded.window_started_at - ? THEN 1 ELSE g.reserved + 1 END,
  window_started_at = CASE WHEN g.window_started_at <= excluded.window_started_at - ?
                           THEN excluded.window_started_at ELSE g.window_started_at END
WHERE g.window_started_at <= excluded.window_started_at - ? OR g.reserved < ?
