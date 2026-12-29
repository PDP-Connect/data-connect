# Keep trying after an outage

Seven failures of the same kind trigger the existing attention notice. An
hourly source can reach that point in 17 hours plus run time. The source
page shows how often DataConnect will try again and offers Sync now.

## One source

- **Due.** Only a runtime-confirmed ordinary read failure qualifies. Try
  daily seven times, then weekly indefinitely. Respect a longer schedule,
  pressure delays, sign-in and existing holds. A busy browser stays due.
  Log one wait until a later attempt ends. Use insertion order across restarts.
- **Claimed.** Once the browser or direct run is ready and holds the
  active-run row, mark the newest ordinary failure conditionally. Only one
  writer can replace the marker it read. After a clock change the same
  timestamp and retry number can recur. Count each claim of that retry
  in the marker too. A stale writer then loses even in the same millisecond.
  A store error produces no run or failure and the next tick reads again.
- **Started.** Check the schedule generation again after the write. A pause,
  edit or stop invalidates the ticket. A restart discards queued work.
  Repeat an interrupted claim after one interval with the same retry number.
  A claim or completion over five minutes ahead is due now. Only a new
  claim writes the current time. A smaller skew keeps the original deadline.
- **Finished.** Success restores normal scheduling. Failure starts the next
  wait from completion. A refusal or unknown result cannot authorize a retry.
  Only after rollback to 0.22.0 or 0.23.1, a completed weekly failure has one try
  left and an interrupted claim stops retries.

[Fluentd](https://github.com/fluent/fluentd/blob/46372ddd521870f6a203baefb5a598209486d0bc/lib/fluent/plugin/output.rb#L1186-L1281)
separates retryable and permanent errors. Weekly retries bound traffic and
can recover without an update. Launch timing and the watchdog stay as in
0.23.1. Loop detection needs a run-wide, monotone measure of work completed,
including bytes saved during large transfers and pages read before upload.
Retries and repeated messages must not increase it.

## Check the rule

In [the model directory](../../reference-implementation/docs/formal/scheduled-retry),
run `npx -y everystate@0.4.2 ScheduledRetry.tla`. Add
`-config StaleClaim.cfg` before the filename to reproduce a pause between
claim and admission. With `-config MovingDeadline.cfg`, the old deadline
moves past a full interval after the clock goes back. The model covers two
writers, two disruptions and repeated failures. Clock steps exceed the skew
tolerance. Progress assumes fair ticks, time advancing, a browser eventually
available and one live server. Start means runtime admission.
