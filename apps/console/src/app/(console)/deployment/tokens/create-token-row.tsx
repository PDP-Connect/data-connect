"use client"
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { PendingButton } from "../../components/pending-button.tsx";
import { IcInput } from "@pdpp/brand-react";
import { useState } from "react"
import { Field } from "../../components/field.tsx"
import { Row } from "../../components/row.tsx"
import { GIVE_FULL_ACCESS } from "./script-access-label.ts"


/** The list's add row (GRAMMAR.md 8): "+ Give a script full access" opens the one field it needs, right under it. */
export function CreateTokenRow({
  action,
  practice = false,
}: {
  action: (formData: FormData) => void | Promise<void>
  practice?: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <Row add expanded={open} label="add" name={GIVE_FULL_ACCESS} onClick={() => setOpen(!open)}>
      {open ? (
        <form action={action} className="rr-g-form">
          <Field id="token-name" label="Name">
            <IcInput id="token-name" name="name" placeholder="Backup script" required />
          </Field>
          <div className="rr-g-form__submit">
            <PendingButton tone="filled" disabled={practice} type="submit" pendingLabel="Working…">
              Give full access
            </PendingButton>
          </div>
        </form>
      ) : null}
    </Row>
  )
}
