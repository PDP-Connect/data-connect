# Set/change/pause/resume a schedule

## Sub-features

This feature is the complete user flow below. The source map's steps, branches, exact visible copy, product forms, and repo-relative code references are retained here.

## How to get to it (user POV)

### 7. Set/change/pause/resume a schedule

**Who starts:** Person; timer starts subsequent runs. **Where:** `/schedules`; source detail has a schedule section/links. **Both forms.** No outside account. V — `apps/console/src/app/(console)/schedules/page.tsx:28-83`; `apps/console/src/app/(console)/schedules/schedule-row.tsx:250-399`.

1. Page header “Schedules”; description “Set automatic refresh cadences for your connectors. Keep high-friction ones (banks, browser-based) manual or infrequent.” It has scheduled and unscheduled sections. Unscheduled description says “These connectors run only when you ask. Use 'Set schedule' to add a cadence, or sync manually from the Records page.” V — `apps/console/src/app/(console)/schedules/page.tsx:46-83`.
2. Row shows mode, automation, “Every: [interval]”, recommended mode/interval, “Last success”, “Last attempt”, total records, “needs human input”, and active run link “running →”. High-friction warning: “This connector typically requires an OTP or manual login. Frequent automatic runs will keep prompting for it.” Or manual browser warning / credentials warning. V — `apps/console/src/app/(console)/schedules/schedule-row.tsx:280-366,420-433`.
3. “Set schedule” opens inline form with “Every” (placeholder “e.g. 30m”), “Jitter (optional)” (“e.g. 5m”), “Save”, “Cancel”; recommended interval may appear. V — `apps/console/src/app/(console)/schedules/schedule-row.tsx:319-322,436-501`.
4. Existing schedule has “Pause” or “Resume”, “Edit schedule”, “Delete”. Changes call connection-scoped schedule endpoints when connection id exists, otherwise connector-level endpoints; page revalidates. V — `apps/console/src/app/(console)/schedules/schedule-row.tsx:293-322`; `apps/console/src/app/(console)/schedules/actions.ts:20-79`; API client in `apps/console/src/app/(console)/lib/operator-runs.ts:1`.
5. Scheduler ineligibility can show “not runnable” and “Manual runs only. [reason] You can still sync this source by hand; pause or delete the schedule to match.” Minimum interval warnings are server-supplied. Local device collector is excluded from server schedules; its own host supervisor controls how often it runs. V — `apps/console/src/app/(console)/schedules/schedule-row.tsx:272-278,369-383`; `packages/local-collector/README.md:8-20`.

**Rough edges:** schedule is connector- or connection-scoped depending on server data; how often the local collector runs is outside this UI; no exact next-run countdown is guaranteed on every row.

## Checking it

- [`pause-and-resume-source`](../../../../e2e/journeys/pause-and-resume-source.journey.ts): Choose how often a data source syncs, pause it, and let it go on

```sh
node e2e/verify-journeys.mjs --only pause-and-resume-source
```

**Not checked:** That a sync starts by itself when its time comes.
