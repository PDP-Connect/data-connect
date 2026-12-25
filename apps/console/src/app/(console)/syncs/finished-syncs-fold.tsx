// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { type ReactNode, useState } from "react";
import { Row } from "../components/row.tsx";

/** A day's syncs that finished without a problem, as one row that opens to them. Closed at first. */
export function FinishedSyncsFold({ name, second, children }: { name: string; second: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {/* The empty mark keeps the line at the text edge of the rows above, which carry their source's mark. */}
      <Row expanded={open} label="sync-fold" mark={<span aria-hidden="true" />} name={name} onClick={() => setOpen(!open)} second={second} />
      {open ? children : null}
    </>
  );
}
