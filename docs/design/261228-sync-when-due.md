# Keep trying after an outage

Seven failures of the same kind trigger the existing attention notice. An
hourly source can reach that point in 17 hours plus run time. The source
page shows how often DataConnect will try again and offers Sync now.

## One source

- **Due.** Only a runtime-confirmed ordinary read failure qualifies. Try
  daily seven times, then weekly indefinitely. Respect a longer schedule,
  pressure delays, sign-in and existing holds. A busy browser stays due.
  Log one wait, including across restarts, until an attempt ends.
- **Claimed.** Once the browser or direct run is ready and holds the
  active-run row, mark the newest ordinary failure conditionally. Only one
  writer can replace the marker it read. A rejected write starts nothing.
  A store error produces no run or failure and the next tick reads again.
- **Started.** Check the schedule generation again after the write. A pause,
  edit or stop invalidates the ticket. A restart discards queued work.
  Repeat an interrupted claim after one interval with the same retry number.
  Treat a future timestamp as now on each read. Never write a clock repair.
- **Finished.** Success restores normal scheduling. Failure starts the next
  wait from completion. A refusal or unknown result cannot authorize a retry.
  On rollback, 0.22.0 sees six tries used after a completed weekly failure.
  Its own exhaustion and interruption rules apply.

[Fluentd](https://github.com/fluent/fluentd/blob/46372ddd521870f6a203baefb5a598209486d0bc/lib/fluent/plugin/output.rb#L1186-L1281)
separates retryable and permanent errors. Weekly retries bound traffic and
can recover without an update. Launch timing and the watchdog stay as in
0.23.0. Loop detection needs a run-wide, monotone measure of work completed,
including bytes saved during large transfers and pages read before upload.
Retries and repeated messages must not increase it.

## Check the rule

In [the model directory](../../reference-implementation/docs/formal/scheduled-retry),
run `npx -y everystate@0.4.2 ScheduledRetry.tla`. Add
`-config StaleClaim.cfg` before the filename to reproduce a pause between
claim and admission. The model covers two writers, two interruptions or
edits, and repeated failures. Progress assumes fair ticks, time advancing,
a browser eventually available and one live server. Start means admission
to the runtime. The model excludes process overlap and child startup.
