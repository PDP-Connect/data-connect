"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState, useTransition } from "react";
import { Input } from "@pdpp/operator-ui/ui/input";
import { Button, buttonClass } from "../../components/button.tsx";
import { Field } from "../../components/field.tsx";
import { requestOwnerAccountRecheck } from "../../components/owner-account-recheck.ts";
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
  | { kind: "passed"; summary: string }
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
    return { kind: "passed", summary: passedSummary(outcome.ownership?.counts ?? {}) };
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
  // What the person has typed, and what the server held when it last answered. Every answer replaces the typed
  // names with the server's, so the page never shows a name the server did not save. `checked` is empty after
  // another page changed the names: nothing can be assigned until this page has checked them again.
  const [typed, setTyped] = useState<Names>({ displayName: state.displayName ?? "", signInName: state.signInName ?? "" });
  const [checked, setChecked] = useState<Names>();
  // The admin's own name as the server last said it holds it, kept apart from `checked`: a refused claim empties
  // `checked` but still tells the page the stored name. Empty means the admin has none yet.
  const [heldName, setHeldName] = useState(state.displayName ?? "");
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();
  const { openWindow } = usePasswordWindow(requestOwnerPasswordWindowAction, () => router.refresh(), PASSWORD_SET_FRAGMENT);
  const passed = state.invitingAllowed || result?.kind === "passed";
  // After a pass the names are the server's, shown as text: a person cannot change them here.
  const saved: Names = checked ?? { displayName: state.displayName ?? "", signInName: state.signInName ?? "" };
  // A claim runs against the names the server holds, so it is off while the fields say something else.
  const claimReady = checked !== undefined && sameNames(typed, checked);
  const edited = !passed && !claimReady;

  /** Take the server's answer as the page's names. */
  function adopt(names: Names) {
    setTyped(names);
    setChecked(names);
    setHeldName(names.displayName);
  }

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
      // While the server holds no name of the admin's, a name chosen in another tab since stays; the answer carries
      // it and the fields show it. Once the page has shown a stored name, what is typed here is the person's choice.
      const outcome = await checkFirstInvite(name, displayName, heldName === "").catch(() => ({
        ok: false as const,
        message: "Couldn’t check. Try again.",
      }));
      if (outcome.ok) {
        adopt({ displayName: outcome.displayName, signInName: outcome.signInName ?? "" });
        setResult(resultOf(outcome));
        // The name is saved: the account menu reads it again now, not at the next page load.
        requestOwnerAccountRecheck();
      } else {
        setMessage(outcome.message);
      }
    });
  }

  /** "Make them mine": the server assigns the records that have no owner, if it still holds the names this page checked. */
  function claim() {
    if (pending || edited || !checked) {
      return;
    }
    const names = checked;
    setMessage("");
    startTransition(async () => {
      const outcome = await claimUnassigned(names).catch(() => ({
        ok: false as const,
        message: "Couldn’t assign these records. Try again.",
      }));
      if (outcome.ok) {
        adopt({ displayName: outcome.displayName, signInName: outcome.signInName ?? "" });
        setResult(resultOf(outcome));
        // The name is saved: the account menu reads it again now, not at the next page load.
        requestOwnerAccountRecheck();
      } else if ("changed" in outcome && outcome.changed) {
        // Another page changed the names: show what the server holds, and check again before anything is assigned.
        setTyped(outcome.changed);
        setChecked(undefined);
        setHeldName(outcome.changed.displayName);
        setMessage(outcome.message);
      } else {
        setMessage(outcome.message);
      }
    });
  }

  return passwordSet || passed ? (
    <form className="rr-g-form" onSubmit={runCheck}>
      {passed ? (
        // The names are fixed now: plain text, drawn from what the server saved, not boxes that cannot be used.
        <dl className={styles.names}>
          <dt>Your name</dt>
          <dd>{saved.displayName}</dd>
          <dt>Your sign-in name</dt>
          <dd>{saved.signInName}</dd>
        </dl>
      ) : (
        <>
          <Field help="This is how people see you." id="invite-display-name" label="Your name">
            <Input
              autoComplete="name"
              id="invite-display-name"
              maxLength={100}
              name="display-name"
              onChange={(event) => setTyped((names) => ({ ...names, displayName: event.target.value }))}
              required
              value={typed.displayName}
            />
          </Field>
          <Field help="Your password stays the same." id="invite-sign-in-name" label="Your sign-in name">
            <Input
              autoCapitalize="none"
              autoComplete="username"
              id="invite-sign-in-name"
              maxLength={32}
              minLength={2}
              name="sign-in-name"
              onChange={(event) => setTyped((names) => ({ ...names, signInName: event.target.value }))}
              required
              spellCheck={false}
              value={typed.signInName}
            />
          </Field>
        </>
      )}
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
