// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

/**
 * A box for choosing a new password: the label, the box, under it the least the server accepts
 * ("At least 15 characters.", said before anyone types), and a Show control that reveals what was typed.
 * The words and the number come from `@pdpp/display/new-password`, the same module the server's
 * minimum is built from. Pages the server draws itself use `renderNewPasswordField` in
 * `hosted-ui.ts`, which says the same words.
 */

import { IcInput } from "@pdpp/brand-react";
import { NEW_PASSWORD_HINT } from "@pdpp/display/new-password";
import { type InputHTMLAttributes, type ReactNode, useState } from "react";
import { Button } from "./button.tsx";
import { Field } from "./field.tsx";
import styles from "./new-password-field.module.css";

type Props = {
  id: string;
  label: string;
  /** False for a box that repeats a password already described above it ("Confirm new password"). */
  hint?: boolean;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "autoComplete" | "id" | "type">;

/** A password box with its Show control inside the field's right edge, on the field's line. */
export function PasswordField({ id, label, help, autoComplete, ...input }: {
  id: string; label: string; help?: ReactNode; autoComplete: string;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "autoComplete" | "id" | "type">) {
  const [shown, setShown] = useState(false);
  return (
    <Field help={help} id={id} label={label}>
      <span className={styles.box}>
        <IcInput {...input} autoComplete={autoComplete} className={styles.input} id={id} type={shown ? "text" : "password"} />
        <span className={styles.show}>
          <Button aria-controls={id} aria-pressed={shown} onClick={() => setShown(!shown)} tone="quiet">
            {shown ? "Hide" : "Show"}
          </Button>
        </span>
      </span>
    </Field>
  );
}

export function NewPasswordField({ id, label, hint = true, ...input }: Props) {
  const hintId = `${id}-hint`;
  return <PasswordField {...input} aria-describedby={hint ? hintId : undefined} autoComplete="new-password"
    help={hint ? <span id={hintId}>{NEW_PASSWORD_HINT}</span> : undefined} id={id} label={label} />;
}
