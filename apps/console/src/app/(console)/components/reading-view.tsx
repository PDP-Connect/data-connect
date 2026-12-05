// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ReadingEntry } from "../sources/lib/reading-view.ts";
import { ReadingFocus } from "./reading-focus.tsx";
import { Row, RowGroup } from "./row.tsx";

/**
 * A record's children read in order: who wrote each, then the text. The one the person opened is
 * marked and scrolled to. Earlier and later pages are links, so a long conversation is never one page.
 * `kind` is the plural the links name ("messages").
 */
export function ReadingView({ entries, focusId, earlierHref, laterHref, kind }: {
  entries: readonly ReadingEntry[];
  focusId?: string | undefined;
  earlierHref?: string | undefined;
  laterHref?: string | undefined;
  kind: string;
}) {
  return (
    <section className="rr-g-reading">
      {earlierHref ? <RowGroup><Row href={earlierHref} name={`Earlier ${kind}`} /></RowGroup> : null}
      <ol className="rr-g-reading__list">
        {entries.map((entry) => (
          <li key={entry.id} id={`record-${entry.id}`} className="rr-g-reading__item" data-focus={entry.id === focusId ? "" : undefined}>
            {entry.actor ? <p className="rr-g-reading__who">{entry.actor}</p> : null}
            <p className="rr-g-record-text">{entry.text}</p>
          </li>
        ))}
      </ol>
      {laterHref ? <RowGroup><Row href={laterHref} name={`Later ${kind}`} /></RowGroup> : null}
      {focusId ? <ReadingFocus /> : null}
    </section>
  );
}
