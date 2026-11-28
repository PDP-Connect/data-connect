"use client"
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { IcInput } from "@pdpp/brand-react";
import { useState } from "react"
import { Field } from "../../components/field.tsx"
import { Row } from "../../components/row.tsx"
import { Button } from "../../components/button.tsx";

/** The list's add row (GRAMMAR.md 8): "+ Create a token" opens the one field it needs, right under it. */
export function CreateTokenRow({
  action,
  practice = false,
}: {
  action: (formData: FormData) => void | Promise<void>
  practice?: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <Row add expanded={open} label="add" name="Create a token" onClick={() => setOpen(!open)}>
      {open ? (
        <form action={action} className="rr-g-form">
          <Field id="token-name" label="Name">
            <IcInput id="token-name" name="name" placeholder="Backup script" required />
          </Field>
          <div className="rr-g-form__submit">
            <Button tone="filled" disabled={practice} type="submit">
              Create a token
            </Button>
          </div>
        </form>
      ) : null}
    </Row>
  )
}
