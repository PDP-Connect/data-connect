// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import { Row, RowGroup } from "../../components/row.tsx";

export function EarlierConnections({ rows }: {
  rows: readonly { readonly key: string; readonly words: string; readonly href?: string; readonly action?: ReactNode; readonly details?: ReactNode }[];
}) {
  if (!rows.length) return null;
  return <RowGroup label="Earlier connections">
    {rows.map(({ key, words, href, action, details }) => <Row key={key} href={href} name={words} action={action}>{details}</Row>)}
  </RowGroup>;
}
