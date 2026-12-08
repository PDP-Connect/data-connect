// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import type { PersonZone } from "../history/day-cut.ts";
import { RecordRow } from "./record-row.tsx";

export const VISIBLE_READ_RECORDS = 6;

export function AppReadRecordsUnavailable() {
  return <p className="rr-g-second" role="status">{"These records can't be shown right now."}</p>;
}

export function AppReadRecordRows({ language, records, now, zone }: { language: string; records: readonly ExplorerFeedEntry[]; now: number; zone: PersonZone }) {
  return records.slice(0, VISIBLE_READ_RECORDS).map(entry => (
    <RecordRow entry={entry} key={JSON.stringify([entry.connectionId, entry.stream, entry.recordId])} language={language} now={now} zone={zone} />
  ));
}
