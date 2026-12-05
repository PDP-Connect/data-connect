// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import { type Crumb, TechnicalDisclosure, ThingPage } from "./page-kinds.tsx";
import { RowGroup } from "./row.tsx";

/**
 * A record read as a record: its title, then where and when it is from, then its main text.
 * The other fields sit under a fold when the page has main text, and in the open when they are
 * the content. What the record is related to comes last.
 */
export function RecordPage({ title, origin, trail, technical, text, named, fields, related, foldFields, foldLabel = "Other details" }: {
  title: string;
  /** Source and date, directly under the title. */
  origin: ReactNode;
  trail: Crumb[];
  technical: string;
  /** The record's main text, already in groups. */
  text?: ReactNode;
  /** Fields the manifest names, in the open straight after the text. */
  named?: ReactNode;
  /** The rest of the record's fields as labelled rows. Left out when there are none. */
  fields?: ReactNode;
  related?: ReactNode;
  foldFields: boolean;
  /** What the fold over the other fields is called. */
  foldLabel?: string;
}) {
  return (
    <ThingPage title={title} intro={origin} trail={trail} technical={technical}>
      {text}
      {named ? <RowGroup>{named}</RowGroup> : null}
      {fields ? foldFields ? <TechnicalDisclosure label={foldLabel}><RowGroup>{fields}</RowGroup></TechnicalDisclosure> : <RowGroup>{fields}</RowGroup> : null}
      {related}
    </ThingPage>
  );
}
