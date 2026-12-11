"use client"
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Row } from "../components/row.tsx"
import { useState, type ComponentProps } from "react"
import { EnrollmentForm } from "./enrollment-form.tsx"
export function CollectorSetup(props: ComponentProps<typeof EnrollmentForm> & { practice?: boolean }) {
  const [open, setOpen] = useState(Boolean(props.defaultConnectorId))
  // GRAMMAR.md 8: the list's add row; it opens the setup form right under it.
  return (
    <Row add expanded={open} label="add" name="Set up a collector" onClick={() => setOpen(!open)}>
      {open ? <EnrollmentForm {...props} /> : null}
    </Row>
  )
}
