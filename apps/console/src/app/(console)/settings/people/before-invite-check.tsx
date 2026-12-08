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
  blockedBeyondClaim,
  passedSummary,
  unassignedWords,
} from "./people-model.ts";

const PASSWORD_SET_FRAGMENT = "#before-invite-password-set";

/** What the server saved for the admin: the names it checked and, once it has passed, fixed. */
type Names = { displayName: string; signInName: string };

type Result =
  | { kind: "passed"; summary: string; signInName: string }
  | {
      kind: "failed";
      summary: string;
      claimOffered: boolean;
      /** The server's own list of what has no owner, shown beside the offer when a claim cannot clear it all. */
      blocker?: string;
    };

/** The sign-in name the server keeps is lower case, whatever was typed. */
const sameNames = (a: Names, b: Names) =>
  a.displayName.trim() === b.displayName.trim() && a.signInName.trim().toLowerCase() === b.signInName.trim().toLowerCase();

/** What an answer from the server shows: a pass with the admin's counts, or why inviting is still off. */
function resultOf(outcome: Extract<CheckFirstInviteResult, { ok: true }>): Result {
  if (outcome.invitingAllowed) {
    return { kind: "passed", signInName: outcome.signInName ?? "", summary: passedSummary(outcome.ownership?.counts ?? {}) };
  }
  const unassigned = outcome.ownership?.claimable ?? 0;
  const alsoBlocked = outcome.ownership !== null && unassigned > 0 && blockedBeyondClaim(outcome.ownership);
  return {
    kind: "failed",
    ...(alsoBlocked && outcome.ownership ? { blocker: outcome.ownership.summary } : {}),
    claimOffered: outcome.claimOffered && unassigned > 0,
    summary:
      unassigned > 0
        ? unassignedWords(unassigned, outcome.claimOffered, alsoBlocked)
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
  // What the person has typed, and what the server last checked and saved (Check sends the typed names; Make them mine sends none).
  const [typed, setTyped] = useState<Names>({ displayName: state.displayName ?? "", signInName: state.signInName ?? "" });
  const [checked, setChecked] = useState<Names>();
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();
  const { openWindow } = usePasswordWindow(requestOwnerPasswordWindowAction, () => router.refresh(), PASSWORD_SET_FRAGMENT);
  const passed = state.invitingAllowed || result?.kind === "passed";
  // After a pass the fields show what the server holds, not what the inputs say.
  const saved: Names = {
    displayName: checked?.displayName ?? state.displayName ?? "",
    signInName: (result?.kind === "passed" ? result.signInName : checked?.signInName) || (state.signInName ?? ""),
  };
  const shown = passed ? saved : typed;
  // A claim runs against the names the server saved, so it is off while the fields say something else.
  const edited = !passed && checked !== undefined && !sameNames(typed, checked);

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
        setChecked({ displayName: displayName.trim(), signInName: outcome.signInName ?? name.trim().toLowerCase() });
        setResult(resultOf(outcome));
      } else {
        setMessage(outcome.message);
      }
    });
  }

  /** "Make them mine": the server assigns the records that have no owner and checks again. */
  function claim() {
    if (pending || edited) {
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
    <form className="rr-g-form" onSubmit={runCheck}>
      <Field help="This is how people see you." id="invite-display-name" label="Your name">
        <input
          autoComplete="name"
          id="invite-display-name"
          maxLength={100}
          name="display-name"
          onChange={(event) => setTyped((names) => ({ ...names, displayName: event.target.value }))}
          readOnly={passed}
          required
          value={shown.displayName}
        />
      </Field>
      <Field help="Your password stays the same." id="invite-sign-in-name" label="Your sign-in name">
        <input
          autoCapitalize="none"
          autoComplete="username"
          id="invite-sign-in-name"
          maxLength={32}
          minLength={2}
          name="sign-in-name"
          onChange={(event) => setTyped((names) => ({ ...names, signInName: event.target.value }))}
          readOnly={passed}
          required
          spellCheck={false}
          value={shown.signInName}
        />
      </Field>
      <h2 className={styles.heading}>Check what is already here</h2>
      <p>Before someone else joins, everything already here needs to belong to you.</p>
      {passed ? (
        <p role="status">
          <StateMark>{result?.kind === "passed" ? result.summary : passedSummary({})}</StateMark>
        </p>
      ) : null}
      {result?.kind === "failed" ? (
        <p role="status">
          <StateMark tone="attention">{result.summary}</StateMark>
        </p>
      ) : null}
      {result?.kind === "failed" && result.blocker ? (
        <p role="status">
          <StateMark tone="attention">{result.blocker}</StateMark>
        </p>
      ) : null}
      {message ? <p role="alert">{message}</p> : null}
      <div className="rr-g-form__submit">
        {passed ? (
          <Link className={buttonClass({ tone: "filled" })} href={INVITE_DIALOG_PATH} prefetch={false}>
            Invite someone
          </Link>
        ) : result?.kind === "failed" && result.claimOffered ? (
          edited ? (
            <>
              <Button disabled tone="outlined" type="button">
                Make them mine
              </Button>
              {/* The form's submit, so Enter checks. After an edit it is the main action: the names are checked before anything is assigned. */}
              <Button disabled={pending} type="submit">
                {pending ? "Checking…" : "Check again"}
              </Button>
            </>
          ) : (
            <>
              <Button disabled={pending} onClick={claim} type="button">
                {pending ? "Assigning…" : "Make them mine"}
              </Button>
              {/* Stays after a failed check: fix a name, press Enter or this button, and the server checks again. */}
              <Button disabled={pending} tone="outlined" type="submit">
                {pending ? "Checking…" : "Check again"}
              </Button>
            </>
          )
        ) : (
          <>
            {result?.kind === "failed" ? (
              <Button disabled tone="outlined" type="button">
                Invite someone
              </Button>
            ) : null}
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
      <div className="rr-g-form__submit">
        <Button onClick={setPassword}>Set a password</Button>
      </div>
      {message ? <p role="alert">{message}</p> : null}
    </div>
  );
}
