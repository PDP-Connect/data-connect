# Audit: what apps read and when

## Sub-features

This feature is the complete user flow below. The source map's steps, branches, exact visible copy, product forms, and repo-relative code references are retained here.

## How to get to it (user POV)

### 10. Audit: what apps read and when

**Who starts:** Person, or product after an app read/write creates trace events. **Where:** `/activity` via sidebar `Audit`, Overview `audit log →`, or linked trace. **Code:** `apps/console/src/app/(console)/activity/page.tsx:1`; `apps/console/src/app/(console)/activity/[traceId]/page.tsx:128-215,264-499`; Overview `apps/console/src/app/(console)/components/views/standing-overview.tsx:185-213` (V).

1. Audit list loads recent trace summaries and shows each trace as a human-readable who/what/outcome row, with status filters and pagination/peek. Recent reads and mutations emit trace events. **V** `apps/console/src/app/(console)/activity/page.tsx:1` comments and rendering; trace mapping modules in `apps/console/src/app/(console)/activity/trace-kind-label.ts:1`, `apps/console/src/app/(console)/activity/trace-timeline-status.ts:1`.
2. Opening a trace shows trace ID, actor, status, related grant and run links, `events`, `page`, optional grant/run counts, and `truncated yes`. Timeline columns are `#`, `event · actor`, `status`, `occurred at`, and `data`. **V** `apps/console/src/app/(console)/activity/[traceId]/page.tsx:327-380,429-455`.
3. Each event can expand `data` JSON; known secret keys (`access_token`, `refresh_token`, `device_code`, `user_code`, etc.) are rendered as `<redacted>`. Five or more adjacent `run.progress_reported` events group as a collapsible progress row; the row shows report count, message, first/last time, and `N individual reports`. **V** `apps/console/src/app/(console)/activity/[traceId]/page.tsx:70-90,139-164,170-260`.
4. Person can follow related grant and sync links; `load more timeline events →` reads later pages. Page includes CLI `pdpp ref trace show <traceId>`, `@pdpp/cli` note, and raw server trace URL. **V** `apps/console/src/app/(console)/activity/[traceId]/page.tsx:383-499`.
5. A non-engineer can learn which actor/client caused a read, when it happened, status, related grant/run, and redacted event details. The page uses protocol event names (for example `record.read`) and identifiers; understanding raw `data` JSON may require technical help. **V** trace detail code.

**Failures:** Missing trace goes to not-found. Unreachable server shows “Reference server unreachable”; empty page says “No events on this page.” Truncated timeline exposes load-more. **V** `apps/console/src/app/(console)/activity/[traceId]/page.tsx:101-126,276-292,438-469`.

**Rough edges:** Overview only shows a recent grouped preview, not the complete log. Event type and raw IDs are technical. Some event payload is redacted, so the person cannot inspect secret values (intentionally). **V** cited files.

## Checking it

- [`audit-history`](../../../../e2e/journeys/audit-history.journey.ts): See which app read my data, and that it read again

```sh
node e2e/verify-journeys.mjs --only audit-history
```

**Not checked:** Filters, and the page of one read.
