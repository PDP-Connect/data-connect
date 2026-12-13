// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { LiveRunStatus } from "../components/live-run-status.tsx";
import { SourceStatusText } from "../components/source-status-text.tsx";
import { sourceListStatus } from "../lib/source-status-words.ts";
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

export function SourceRowStatus({ instance, lastSyncShown = false }: {
  instance: SourceInstanceView;
  /** True where the row itself shows when it last synced, so the status must not say it again. */
  lastSyncShown?: boolean;
}) {
  const { tone } = instance.statusWords;
  const shown = sourceListStatus(instance.statusWords, lastSyncShown);
  const { head, when } = splitStatusWhen(shown);
  if (!head && !when) return null;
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
