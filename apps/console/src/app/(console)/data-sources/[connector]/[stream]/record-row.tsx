// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseTimestampValue, type RecordPreview } from "@pdpp/display";
import { Row } from "../../../components/row.tsx";
import { exploreRecordRow, exploreRecordSecond, type RecordLead } from "../../../explore/explore-presentation.ts";
import { personDateWithYear, personDay, personTime, type PersonZone } from "../../../history/day-cut.ts";

/**
 * One record row of a single stream's page. The page already says whose records
 * these are and which kind they are, so the row carries the record's own title,
 * its one second line, and its time and amount — drawn with the shared grid row
 * (`.rr-g-row` + the record name/second classes), so the narrow-width record-row
 * rules keep the title readable on a phone. Split out of the page so the row can
 * be rendered under the shipped CSS in a browser test.
 */
export function StreamRecordRow({
  connectionDisplayName,
  displayAt,
  href,
  language = "en-GB",
  lead,
  now,
  preview,
  stream,
  zone,
}: {
  connectionDisplayName: string;
  displayAt: string;
  href: string;
  language?: string;
  /** What a record with no text of its own leads with, in place of the second line. */
  lead?: RecordLead | undefined;
  now: number;
  preview: RecordPreview | undefined;
  stream: string;
  zone: PersonZone;
}) {
  const row = exploreRecordRow({ connectionDisplayName, displayAt, preview, stream }, now, zone, language);
  const eventAt = parseTimestampValue(preview?.eventAt);
  const eventTime = eventAt?.kind === "instant" ? eventAt.dateTime : undefined;
  const second = lead?.text ?? exploreRecordSecond({ connectionDisplayName, preview, stream }, { hideKind: true });
  return (
    <Row
      aria-label={`Open ${row.title} · ${row.kind} · ${row.source}`}
      href={href}
      name={<span className="rr-g-record-name">{row.title}</span>}
      oneLine
      second={second === undefined ? undefined : <span className={lead?.muted ? "rr-g-record-second text-muted-foreground" : "rr-g-record-second"} title={second}>{second}</span>}
      time={
        <span>
          {preview?.amount ? <span className="rr-g-record-figure">{preview.amount}</span> : null}
          {eventTime ? (
            <time dateTime={eventTime}>
              {personDateWithYear(personDay(eventTime, zone), language, true)}, {personTime(eventTime, zone, language)}
            </time>
          ) : row.time}
        </span>
      }
    />
  );
}