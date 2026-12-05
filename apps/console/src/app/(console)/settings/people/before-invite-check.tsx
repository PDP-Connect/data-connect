"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState, useTransition } from "react";
import { Button, buttonClass } from "../../components/button.tsx";
import { Field } from "../../components/field.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { requestOwnerPasswordWindowAction } from "../owner-password-first-setup-actions.ts";
import { usePasswordWindow } from "../password-gate.ts";
import styles from "./before-invite-check.module.css";
import { checkFirstInvite } from "./people-actions.ts";
import { type FirstInviteState, INVITE_DIALOG_PATH, passedSummary } from "./people-model.ts";

const PASSWORD_SET_FRAGMENT = "#before-invite-password-set";

type Result = { kind: "passed"; summary: string } | { kind: "failed"; summary: string };

/**
 * The first-invite check, as a page of its own (mock-1202 before-invite-pass). A pass is shown as
 * the admin's own count and leads to the invitation dialog; the server records the pass, so a later
 * visit shows it again without the counts.
 */
export function BeforeInviteCheck({ state, passwordSet }: { state: FirstInviteState; passwordSet: boolean }) {
  const router = useRouter();
  const [result, setResult] = useState<Result>();
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();
  const { openWindow } = usePasswordWindow(requestOwnerPasswordWindowAction, () => router.refresh(), PASSWORD_SET_FRAGMENT);
  const passed = state.invitingAllowed || result?.kind === "passed";

  async function setPassword() {
    setMessage("");
    try {
      const outcome = await openWindow();
      if (!outcome.ok) {
        setMessage(outcome.message);
      }
    } catch {
      setMessage("Couldn’t open the password window. Try again.");
    }
  }

  function runCheck(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) {
      return;
    }
    const name = String(new FormData(event.currentTarget).get("sign-in-name") ?? "");
    setMessage("");
    startTransition(async () => {
      const outcome = await checkFirstInvite(name).catch(() => ({
        ok: false as const,
        message: "Couldn’t check. Try again.",
      }));
      if (!outcome.ok) {
        setMessage(outcome.message);
      } else if (outcome.invitingAllowed) {
        setResult({ kind: "passed", summary: passedSummary(outcome.ownership?.counts ?? {}) });
      } else {
        setResult({ kind: "failed", summary: outcome.ownership?.summary ?? "Inviting is off until this is fixed." });
      }
    });
  }

  if (!(passwordSet || passed)) {
    return (
      <div className="rr-g-stack">
        <h2 className={styles.heading}>Set a password</h2>
        <p>Choose your own password before inviting someone.</p>
        <div>
          <Button onClick={setPassword}>Set a password</Button>
        </div>
        {message ? <p role="alert">{message}</p> : null}
      </div>
    );
  }

  return (
    <form className="rr-g-stack" onSubmit={runCheck}>
      <Field help="Your password stays the same." id="invite-sign-in-name" label="Your sign-in name">
        <input
          autoCapitalize="none"
          autoComplete="username"
          defaultValue={state.signInName ?? ""}
          id="invite-sign-in-name"
          maxLength={32}
          minLength={2}
          name="sign-in-name"
          readOnly={passed}
          required
          spellCheck={false}
        />
      </Field>
      <h2 className={styles.heading}>Check what is already here</h2>
      <p>Every data source, record, app, token, collector, schedule and alert must belong to you.</p>
      {passed ? (
        <p role="status">
          <StateMark>{result?.kind === "passed" ? result.summary : "Everything here is yours."}</StateMark>
        </p>
      ) : null}
      {result?.kind === "failed" ? (
        <p role="status">
          <StateMark tone="attention">{result.summary}</StateMark>
        </p>
      ) : null}
      {message ? <p role="alert">{message}</p> : null}
      <div>
        {passed ? (
          <Link className={buttonClass({ tone: "filled" })} href={INVITE_DIALOG_PATH} prefetch={false}>
            Invite someone
          </Link>
        ) : (
          <Button disabled={pending} type="submit">
            {pending ? "Checking…" : "Check"}
          </Button>
        )}
      </div>
    </form>
  );
}
