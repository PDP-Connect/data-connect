"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import type { FormEvent, } from "react";
import { useState } from "react";
import { Button } from "../../components/button.tsx";
import { Field } from "../../components/field.tsx";
import type { SignInHelpActionResult } from "./sign-in-help-actions.ts";
import { CHANGE_NOT_SAVED, SETTING_LABEL, SETTING_OFF, SETTING_ON, SETTING_PASSWORD_PROMPT } from "./sign-in-help-words.ts";

/** Settings › Password and sign-in › "Let an admin help me get back in". Only shown to a person with their own password. */
export function SignInHelpSetting({
  on,
  setHelp,
}: {
  on: boolean;
  setHelp: (on: boolean, currentPassword?: string) => Promise<SignInHelpActionResult>;
}) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  async function change(next: boolean, currentPassword?: string) {
    setBusy(true);
    setProblem("");
    try {
      const result = await setHelp(next, currentPassword);
      if (result.ok) {
        setAsking(false);
        router.refresh();
      } else {
        setProblem(result.message);
      }
    } catch {
      setProblem(CHANGE_NOT_SAVED);
    } finally {
      setBusy(false);
    }
  }

  function turnOn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const password = new FormData(event.currentTarget).get("currentPassword");
    void change(true, typeof password === "string" ? password : "");
  }

  return (
    <div className="rr-g-stack">
      <p>
        <strong>{SETTING_LABEL}</strong>
      </p>
      <p>{on ? SETTING_ON : SETTING_OFF}</p>
      {on ? (
        <Button disabled={busy} onClick={() => void change(false)} tone="outlined" type="button">
          {busy ? "Turning off…" : "Turn off"}
        </Button>
      ) : asking ? (
        <form className="rr-g-form" onSubmit={turnOn}>
          <Field help={SETTING_PASSWORD_PROMPT} id="sign-in-help-password" label="Password">
            <input autoComplete="current-password" id="sign-in-help-password" name="currentPassword" required type="password" />
          </Field>
          <div className="rr-g-buttons">
            <Button disabled={busy} tone="outlined" type="submit">
              {busy ? "Turning on…" : "Turn on"}
            </Button>
            <Button disabled={busy} onClick={() => setAsking(false)} tone="outlined" type="button">
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <Button onClick={() => setAsking(true)} tone="outlined" type="button">
          Turn on
        </Button>
      )}
      {problem ? <p role="alert">{problem}</p> : null}
    </div>
  );
}
