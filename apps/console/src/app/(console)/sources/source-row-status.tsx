// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatRelative } from "@pdpp/display";
import { usePersonDate } from "../history/person-date-context.tsx";
import { LiveRunStatus } from "../components/live-run-status.tsx";
import { SourceStatusText } from "../components/source-status-text.tsx";
import type { SourceInstanceView } from "./sources-view-model.ts";

const TIME_SEPARATOR = " · ";

/**
 * Status words that carry a time ("Trying again on its own · last synced 12 Jun")
 * split at the first dot: the time never breaks inside itself and drops to its own
 * line, without the dot, when the whole status does not fit. The words themselves
 * still come only from the shared status result.
 */
function splitStatusWhen(words: string): { head: string; when: string | null } {
  const at = words.indexOf(TIME_SEPARATOR);
  if (at === -1) {
    return { head: words, when: null };
  }
  return { head: words.slice(0, at), when: words.slice(at + TIME_SEPARATOR.length) };
}

/** Keep the row's reason when its last successful sync already has its own slot. */
export function withoutLastSync(words: string): string {
  const cadence = words.match(/^Last synced .+?\. ((?:DataConnect checks|It should sync) .+)$/);
  if (cadence) return cadence[1] ?? words;
  const failedChecks = words.match(/ has not synced since .+?\. (The last \d+ checks .+)$/u);
  if (failedChecks) return failedChecks[1] ?? words;
  const missing = words.match(/^(.+\.) Last synced .+$/u);
  if (missing) return missing[1] ?? words;
  if (/^(?:Last synced|Synced|Imported) /u.test(words)) return "";
  const { head, when } = splitStatusWhen(words);
  if (/^(Synced|Up to date|Imported)\.?$/u.test(head)) return "";
  return when && /^(last synced|synced) /i.test(when) ? head : words;
}

/** "Started 5 minutes ago" for a running sync, or nothing when its start is unknown. */
function startedWords(startedAt: string | null | undefined, dates: ReturnType<typeof usePersonDate>): string {
  return startedAt && Number.isFinite(Date.parse(startedAt)) ? `Started ${formatRelative(startedAt, Date.now(), dates)}` : "";
}

export function SourceRowStatus({ instance, lastSyncShown = false, inSyncingGroup = false, inPausedGroup = false }: {
  instance: SourceInstanceView;
  /** True where the row itself shows when it last synced, so the status must not say it again. */
  lastSyncShown?: boolean;
  /** True in the "Syncing now" group: its rows do not repeat the group's name, only how long. */
  inSyncingGroup?: boolean;
  /** True in the "Paused" group: its rows do not repeat the group's name, only how old the data is. */
  inPausedGroup?: boolean;
}) {
  const dates = usePersonDate();
  const { tone, words } = instance.statusWords;
  const startedAt = instance.runningStartedAt;
  const groupWords = inSyncingGroup && words === "Syncing now"
    ? startedWords(startedAt, dates)
    : inPausedGroup && instance.statusWords.row === 10
      ? (lastSyncShown ? "" : "Not synced yet")
      : null;
  const shown = groupWords ?? (lastSyncShown ? withoutLastSync(words) : words);
  const { head, when } = splitStatusWhen(shown);
  if (!head && !when) {
    return (
      <span
        data-source-id={instance.connectionId ?? instance.id}
        data-status-row={instance.statusWords.row}
        hidden
      />
    );
  }
  return (
    <span
      className="rr-s-row__status"
      data-source-id={instance.connectionId ?? instance.id}
      data-status-row={instance.statusWords.row}
    >
      <LiveRunStatus active={instance.statusWords.row === 11}>
        <span className="rr-s-row__status-parts">
          <SourceStatusText className="rr-s-row__status-part" status={{ tone, words: head }} />
          {when ? <SourceStatusText className="rr-s-row__status-part rr-s-row__status-when" status={{ tone, words: when }} /> : null}
        </span>
      </LiveRunStatus>
    </span>
  );
}
