// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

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

/**
 * The status words with their last-synced time taken out, for a row that
 * already shows that time once beside the status (the list row's trailing
 * "Last synced …", from the one relative-time function). Only the separable
 * time clause goes: "Up to date · synced 3 minutes ago" and "Synced 3 minutes ago" leave
 * nothing (a healthy row is its age alone), and words that say nothing but the
 * time ("Last synced 3 minutes ago.") leave nothing. A different time in the
 * words (a next sync, a failure sentence) is not this fact and stays.
 */
function withoutLastSync(words: string): string {
  const manual = words.match(/^Last synced .+?\. (DataConnect checks .+)$/);
  if (manual) return manual[1] ?? words;
  if (/^Last synced .+$/.test(words)) return "";
  // "Synced 3 minutes ago" and "Imported 3 minutes ago" are the age alone, with no " · " to split on.
  if (/^(?:Synced|Imported) [^.·]+\.?$/u.test(words)) return "";
  const { head, when } = splitStatusWhen(words);
  // A healthy row has no status line, only its age: "Synced", "Up to date" and
  // "Imported" say nothing the age beside them does not.
  if (/^(Synced|Up to date|Imported)$/.test(head)) return "";
  if (when && /^(last synced|synced) /i.test(when)) return head;
  return words;
}

export function SourceRowStatus({ instance, lastSyncShown = false }: {
  instance: SourceInstanceView;
  /** True where the row itself shows when it last synced, so the status must not say it again. */
  lastSyncShown?: boolean;
}) {
  const { tone, words } = instance.statusWords;
  const shown = lastSyncShown ? withoutLastSync(words) : words;
  const { head, when } = splitStatusWhen(shown);
  if (!head && !when) {
    return (
      <span
        className="rr-s-row__status"
        data-source-id={instance.connectionId ?? instance.id}
        data-status-row={instance.statusWords.row}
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
