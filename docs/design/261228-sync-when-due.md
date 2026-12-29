# Keep a source on its schedule after an outage

Seven failures of the same kind trigger attention. For an hourly source that
can take 17 hours plus run time. This is a count, not a week of evidence.
Today the source page says when retries run out. A restart during a retry
can also stop the schedule, without that explanation.

## Rule per source

- On the seventh failure, keep the attention notice. Only a runtime-confirmed
  ordinary read failure qualifies for slower automatic attempts. Try daily
  seven times, then weekly for as long as the outage lasts. Never shorten
  the person's interval or bypass a pressure delay. Measure from completion.
  The source page shows the cadence and offers Sync now when available.
- Success restores the usual schedule. A manual run starts a new decision.
  A refusal or unknown result cannot authorize another attempt. Sign-in,
  unanswered questions and repeated crashes retain their own holds.
- Reserve once against the last ordinary failure. If a restart interrupts
  that attempt or no run starts, keep the reservation number and wait a full
  interval from reservation before replacing it atomically. A later result
  takes precedence. A restart alone says nothing about the source.
- Spread automatic starts after boot or sleep. Never wait for another run
  to finish. A browser wait stays due and gets one history entry until a
  real attempt breaks the wait.
- A long archive or download may report only text. Keep the existing
  inactivity timer. Before detecting loops, connectors need to report a
  run-wide counter of completed work that never resets between streams
  or phases. Include bytes saved during long transfers and pages processed
  before the first upload. Repeating a message or retrying the same work
  must leave the counter unchanged.

## Evidence and model

[Fluentd](https://github.com/fluent/fluentd/blob/46372ddd521870f6a203baefb5a598209486d0bc/lib/fluent/plugin/output.rb#L1186-L1281)
separates retryable failures from permanent errors.
[Temporal](https://docs.temporal.io/encyclopedia/detecting-activity-failures)
distinguishes a heartbeat from a whole-attempt limit. Weekly is a product
choice. It bounds traffic and recovers when a service returns without an
app update.

The exhaustive test in `scheduler-daily-slot.test.ts` crosses the daily and
weekly boundaries with outcomes, restarts and ticks just before and at the
deadline. Both stores test competing claims. The existing simulated scheduler
checks recovery and the single attention notice over a long outage.
