"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcInput } from "@pdpp/brand-react";
import { useRouter } from "next/navigation";
import type { FormEvent, } from "react";
import { useState } from "react";
import { Button } from "../../components/button.tsx";
import { Field } from "../../components/field.tsx";
import { CHANGE_NOT_SAVED, SETTING_LABEL, SETTING_OFF_DETAIL, SETTING_PASSWORD_PROMPT, settingOff, settingOn } from "./sign-in-help-words.ts";
import { turnSignInHelp } from "./turn-sign-in-help.ts";

/** Settings › My sign-in › "Let an admin help me get back in". Only shown to a person with their own password. */
export function SignInHelpSetting({ on, hasRecoveryCode }: { on: boolean; hasRecoveryCode: boolean }) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  async function change(next: boolean, currentPassword?: string) {
    setBusy(true);
    setProblem("");
    try {
      const result = await turnSignInHelp(next, currentPassword);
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
      <p className="rr-g-group__label">{SETTING_LABEL}</p>
      <p>{on ? settingOn({ hasRecoveryCode }) : settingOff({ hasRecoveryCode })}</p>
      {on ? null : <p>{SETTING_OFF_DETAIL}</p>}
      {on ? (
        <Button disabled={busy} onClick={() => void change(false)} tone="outlined" type="button">
          {busy ? "Turning off…" : "Turn off"}
        </Button>
      ) : asking ? (
        <form className="rr-g-form" onSubmit={turnOn}>
          <Field help={SETTING_PASSWORD_PROMPT} id="sign-in-help-password" label="Password">
            <IcInput autoComplete="current-password" id="sign-in-help-password" name="currentPassword" required type="password" />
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
