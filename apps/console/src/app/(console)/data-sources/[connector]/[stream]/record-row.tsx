// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { RecordPreview } from "@pdpp/display";
import { Row } from "../../../components/row.tsx";
import { exploreRecordRow, exploreRecordSecond, type RecordLead } from "../../../explore/explore-presentation.ts";
import { declaredRecordDateTime } from "../../../explore/record-calendar-day.ts";
import type { PersonZone } from "../../../history/day-cut.ts";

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
<<<<<<< HEAD
  language,
=======
  lead,
>>>>>>> 16fcc11bc674afe308ef7bff468d9263e4b02825
  now,
  preview,
  stream,
  zone,
}: {
  connectionDisplayName: string;
  displayAt: string;
  href: string;
<<<<<<< HEAD
  language: string;
=======
  /** What a record with no text of its own leads with, in place of the second line. */
  lead?: RecordLead | undefined;
>>>>>>> 16fcc11bc674afe308ef7bff468d9263e4b02825
  now: number;
  preview: RecordPreview | undefined;
  stream: string;
  zone: PersonZone;
}) {
<<<<<<< HEAD
  const row = exploreRecordRow({ connectionDisplayName, displayAt, preview, stream }, now, zone, language);
  const second = exploreRecordSecond({ connectionDisplayName, preview, stream }, { hideKind: true });
=======
  const row = exploreRecordRow({ connectionDisplayName, displayAt, preview, stream }, now, zone);
  const eventTime = declaredRecordDateTime(preview?.eventAt, zone);
  const second = lead?.text ?? exploreRecordSecond({ connectionDisplayName, preview, stream }, { hideKind: true });
>>>>>>> 16fcc11bc674afe308ef7bff468d9263e4b02825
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
          {eventTime ? <time dateTime={eventTime.dateTime}>{eventTime.label}</time> : row.time}
        </span>
      }
    />
  );
}