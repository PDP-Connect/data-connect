// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import { type Crumb, TechnicalDisclosure, ThingPage } from "./page-kinds.tsx";
import { formattedRecordText } from "../../../../../../reference-implementation/vendor/display/src/record/formatted-text-signs.ts";
import { RecordBodyText } from "./record-body-text.tsx";
import { RowGroup } from "./row.tsx";
import { TechnicalDetailsLink } from "./technical-details-link.tsx";

/**
 * A record read as a record: its title, then where and when it is from, then its main text.
 * The other fields sit under a fold when the page has main text, and in the open when they are
 * the content. What the record is related to comes last. A page has one fold: the link to its
 * technical details sits at the end of it, and at the foot only when there is no fold.
 */
export function RecordPage({ title, origin, trail, technical, text, named, fields, related, foldFields, author, sender, body, bodyFormat }: {
  title: string;
  /** Source and date, directly under the title. */
  origin: ReactNode;
  /** A declared actor, for an individual piece of authored text. */
  sender?: string | undefined;
  /** This record’s own text, separate from any ordered children. */
  body?: string | undefined;
  /** Only the schema-aware caller may attest that the body has no declared media type. */
  bodyFormat?: { contentMediaType?: unknown };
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
  /** Who wrote the record, as the manifest declares it, read above the main text. */
  author?: string | undefined;
}) {
  const folded = Boolean(fields && foldFields);
  return (
    <ThingPage title={title} intro={sender ? <>From {sender}{origin ? <> · {origin}</> : null}</> : origin} trail={trail} technical={folded ? undefined : technical}>
      {author ? <p className="rr-g-record-author">{author}</p> : null}
      {body ? <RowGroup><RecordBodyText text={body} markdown={bodyFormat !== undefined && formattedRecordText(body, bodyFormat.contentMediaType)} /></RowGroup> : null}
      {text}
      {named ? <RowGroup>{named}</RowGroup> : null}
      {fields ? folded ? <TechnicalDisclosure label="Details"><RowGroup>{fields}</RowGroup><TechnicalDetailsLink href={technical} /></TechnicalDisclosure> : <RowGroup>{fields}</RowGroup> : null}
      {related}
    </ThingPage>
  );
}
