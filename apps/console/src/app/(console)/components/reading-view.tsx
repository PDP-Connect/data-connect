// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords } from "@pdpp/display/plain-words";
import { declaredRecordDateTime } from "../explore/record-calendar-day.ts";
import { DEFAULT_LANGUAGE } from "../history/day-cut.ts";
import type { PersonZone } from "../history/day-cut.ts";
import { type ReadingItem, readingAuthorLabel } from "../sources/lib/reading-view.ts";
import { TechnicalDisclosure } from "./page-kinds.tsx";
import { RecordBodyText } from "./record-body-text.tsx";
import { ReadingFocus } from "./reading-focus.tsx";
import { Row, RowGroup } from "./row.tsx";

/**
 * A record's children read in order. A declared actor is shown as written or labelled by its declared
 * class. A declared event time is shown in the reader's zone. Steps between messages are one
 * quiet line that opens them in place. The record the person opened is marked and scrolled to. Earlier
 * and later pages are links, so a long conversation is never one page. `kind` is the plural the links
 * name ("messages").
 */
export function ReadingView({ items, focusId, earlierHref, laterHref, kind, kindSingular, fromStartHref, language, now, parentKind, sourceName, zone = 0 }: {
  items: readonly ReadingItem[];
  focusId?: string | undefined;
  earlierHref?: string | undefined;
  laterHref?: string | undefined;
  kind: string;
  kindSingular: string;
  /** The person's language; the app default when omitted. */
  language?: string | undefined;
  /** The page's one clock, so every date on it drops the year by the same rule. */
  now: number;
  /** Set when the opened message is past what the page could reach: it is shown alone, and this reads from the start. */
  fromStartHref?: string | undefined;
  /** What the record read in order is called, in the singular ("conversation"). */
  parentKind?: string | undefined;
  /** What the service is called: the data source's own name. */
  sourceName: string;
  zone?: PersonZone;
}) {
  const marked = (id: string) => (id === focusId ? "" : undefined);
  return (
    <section className="rr-g-reading">
      {earlierHref ? <RowGroup><Row href={earlierHref} name={`Earlier ${kind}`} /></RowGroup> : null}
      <ol className="rr-g-reading__list">
        {items.map((item) => {
          const date = item.kind === "message" ? declaredRecordDateTime(item.eventAt, zone, language ?? DEFAULT_LANGUAGE, now) : null;
          return item.kind === "steps" ? (
            <li key={item.id} className="rr-g-reading__steps">
              <TechnicalDisclosure label={`${countWords(item.steps.length, { one: "step", other: "steps" }, "en-US")} not shown`} open={item.steps.some((step) => step.id === focusId)}>
                {item.steps.map((step) => (
                  <p key={step.id} id={`record-${step.id}`} className="rr-g-record-text rr-g-reading__step" data-focus={marked(step.id)}>{step.text}</p>
                ))}
              </TechnicalDisclosure>
            </li>
          ) : (
            <li key={item.id} id={`record-${item.id}`} className="rr-g-reading__item" data-focus={marked(item.id)}>
              {item.by || date ? <p className="rr-g-reading__who">
                {item.by ? readingAuthorLabel(item.by, sourceName) : null}
                {item.by && date ? " · " : null}
                {date ? <time dateTime={date.dateTime}>{date.label}</time> : null}
              </p> : null}
              <RecordBodyText text={item.text} markdown={item.markdown} />
            </li>
          );
        })}
      </ol>
      {fromStartHref ? (
        <>
          <p className="rr-g-reading__notice">{`This ${kindSingular} is far into a long ${parentKind ?? "record"}.`}</p>
          <RowGroup><Row href={fromStartHref} name={`Read the ${parentKind ?? "record"} from the start`} /></RowGroup>
        </>
      ) : null}
      {laterHref ? <RowGroup><Row href={laterHref} name={`Later ${kind}`} /></RowGroup> : null}
      {focusId ? <ReadingFocus /> : null}
    </section>
  );
}
