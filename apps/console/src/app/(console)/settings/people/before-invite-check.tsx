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
import { checkFirstInvite, claimUnassigned } from "./people-actions.ts";
import {
  type CheckFirstInviteResult,
  type FirstInviteState,
  INVITE_DIALOG_PATH,
  passedSummary,
  unassignedWords,
} from "./people-model.ts";

const PASSWORD_SET_FRAGMENT = "#before-invite-password-set";

type Result =
  | { kind: "passed"; summary: string }
  | { kind: "failed"; summary: string; claimOffered: boolean };

/** What an answer from the server shows: a pass with the admin's counts, or why inviting is still off. */
function resultOf(outcome: Extract<CheckFirstInviteResult, { ok: true }>): Result {
  if (outcome.invitingAllowed) {
    return { kind: "passed", summary: passedSummary(outcome.ownership?.counts ?? {}) };
  }
  const unassigned = outcome.ownership?.claimable ?? 0;
  return {
    kind: "failed",
    claimOffered: outcome.claimOffered && unassigned > 0,
    summary:
      unassigned > 0
        ? unassignedWords(unassigned, outcome.claimOffered)
        : (outcome.ownership?.summary ?? "Inviting is off until this is fixed."),
  };
}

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
    const form = new FormData(event.currentTarget);
    const name = String(form.get("sign-in-name") ?? "");
    const displayName = String(form.get("display-name") ?? "");
    setMessage("");
    startTransition(async () => {
      const outcome = await checkFirstInvite(name, displayName).catch(() => ({
        ok: false as const,
        message: "Couldn’t check. Try again.",
      }));
      if (outcome.ok) {
        setResult(resultOf(outcome));
      } else {
        setMessage(outcome.message);
      }
    });
  }

  /** "Make them mine": the server assigns the records that have no owner and checks again. */
  function claim() {
    if (pending) {
      return;
    }
    setMessage("");
    startTransition(async () => {
      const outcome = await claimUnassigned().catch(() => ({
        ok: false as const,
        message: "Couldn’t assign these records. Try again.",
      }));
      if (outcome.ok) {
        setResult(resultOf(outcome));
      } else {
        setMessage(outcome.message);
      }
    });
  }

  return passwordSet || passed ? (
    <form className="rr-g-stack" onSubmit={runCheck}>
      <Field help="This is how people see you." id="invite-display-name" label="Your name">
        <input
          autoComplete="name"
          defaultValue={state.displayName ?? ""}
          id="invite-display-name"
          maxLength={100}
          name="display-name"
          readOnly={passed}
          required
        />
      </Field>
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
      <p>Before someone else joins, everything already here needs to belong to you.</p>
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
        ) : result?.kind === "failed" && result.claimOffered ? (
          <>
            <Button disabled={pending} onClick={claim} type="button">
              {pending ? "Assigning…" : "Make them mine"}
            </Button>{" "}
            {/* Stays after a failed check: fix a name, press Enter or this button, and the server checks again. */}
            <Button disabled={pending} tone="outlined" type="submit">
              {pending ? "Checking…" : "Check again"}
            </Button>
          </>
        ) : (
          <>
            {result?.kind === "failed" ? (
              <Button disabled tone="outlined" type="button">
                Invite someone
              </Button>
            ) : null}{" "}
            <Button disabled={pending} type="submit">
              {pending ? "Checking…" : result?.kind === "failed" ? "Check again" : "Check"}
            </Button>
          </>
        )}
      </div>
    </form>
  ) : (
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
