"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcInput } from "@pdpp/brand-react"
import { useState, type FormEvent } from "react"
import { Button } from "../components/button.tsx"
import { Field } from "../components/field.tsx"
import { requestOwnerAccountRecheck } from "../components/owner-account-recheck.ts"
import type { SaveYourNameResult } from "./your-name-actions.ts"
import { YOUR_NAME_SAVE_FAILED } from "./your-name-words.ts"

/** The textbox's own id. The page's "Your name" group has a different id, so the label points at the textbox. */
export const YOUR_NAME_FIELD_ID = "your-name-field"

/**
 * "Your name": the signed-in person names themself. The server keeps it as their own choice and shows it in the
 * account menu, the People list and the invitations they send. `save` is the `saveYourName` server action. The
 * textbox's label is the only place that says "Your name": a name on the form too would be read out twice.
 */
export function YourNameSetting({
  name,
  nameSource,
  serviceName,
  serviceLabel,
  save,
  restoreServiceName,
}: {
  name: string | null
  nameSource?: string | null
  serviceName?: string | null
  serviceLabel?: string | null
  save: (name: string) => Promise<SaveYourNameResult>
  restoreServiceName?: () => Promise<SaveYourNameResult>
}) {
  const [value, setValue] = useState(name ?? "")
  const [source, setSource] = useState(nameSource ?? null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ text: string; role: "status" | "alert" } | null>(null)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setMessage(null)
    try {
      const result = await save(value)
      if (result.ok) {
        setValue(value.trim())
        setSource("typed")
        setMessage({ text: "Saved.", role: "status" })
        requestOwnerAccountRecheck()
      } else {
        setMessage({ text: result.message, role: "alert" })
      }
    } catch {
      setMessage({ text: YOUR_NAME_SAVE_FAILED, role: "alert" })
    } finally {
      setBusy(false)
    }
  }

  async function restoreThatName() {
    if (busy || !restoreServiceName || !serviceName) return
    setBusy(true)
    setMessage(null)
    try {
      const result = await restoreServiceName()
      if (result.ok) {
        setValue(serviceName)
        setSource("provider")
        setMessage({ text: "Saved.", role: "status" })
        requestOwnerAccountRecheck()
      } else {
        setMessage({ text: result.message, role: "alert" })
      }
    } catch {
      setMessage({ text: YOUR_NAME_SAVE_FAILED, role: "alert" })
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="rr-g-form" onSubmit={event => void submit(event)}>
      <Field help="Shown in your account menu, to the people here, and on invitations you send." id={YOUR_NAME_FIELD_ID} label="Your name">
        <IcInput
          autoComplete="name"
          id={YOUR_NAME_FIELD_ID}
          maxLength={100}
          onChange={event => setValue(event.target.value)}
          readOnly={busy}
          required
          type="text"
          value={value}
        />
      </Field>
      {source === "typed" && serviceName && serviceLabel ? (
        <p>
          {serviceLabel} calls you {serviceName}.{" "}
          <Button disabled={busy} onClick={() => void restoreThatName()} tone="outlined" type="button">
            Use that name
          </Button>
        </p>
      ) : source === "provider" && serviceLabel ? (
        <p>From {serviceLabel}. It changes when you change it there.</p>
      ) : null}
      {message ? <p role={message.role}>{message.text}</p> : null}
      <div className="rr-g-form__submit">
        <Button disabled={busy} tone="outlined" type="submit">
          {busy ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  )
}
