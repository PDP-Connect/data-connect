// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { RecordPlacement, RecordPreview } from "@pdpp/display";
import { Row } from "../../../components/row.tsx";
import { exploreRecordRow, exploreRecordSecond, presentRecordRowDate, type RecordLead } from "../../../explore/explore-presentation.ts";
import { DEFAULT_LANGUAGE, type PersonZone } from "../../../history/day-cut.ts";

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
  displayIsSemantic,
  href,
  language = DEFAULT_LANGUAGE,
  lead,
  now,
  placement,
  preview,
  stream,
  zone,
}: {
  connectionDisplayName: string;
  displayAt: string;
  displayIsSemantic?: boolean | undefined;
  href: string;
  language?: string;
  /** What a record with no text of its own leads with, in place of the second line. */
  lead?: RecordLead | undefined;
  now: number;
  placement?: RecordPlacement | null | undefined;
  preview: RecordPreview | undefined;
  stream: string;
  zone: PersonZone;
}) {
  const row = exploreRecordRow({ connectionDisplayName, displayAt, displayIsSemantic, placement, preview, stream }, now, zone, language);
  const date = presentRecordRowDate({
    displayAt, displayIsSemantic, placement, legacyEventAt: preview?.eventAt, fallbackLabel: row.time,
    language, now, zone, showInstant: true,
  });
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
          {date.dateTime && date.label ? <time dateTime={date.dateTime}>{date.label}</time> : date.label}
        </span>
      }
    />
  );
}