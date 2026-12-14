"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  IcDialog,
  IcDialogBackdrop,
  IcDialogClose,
  IcDialogDescription,
  IcDialogPopup,
  IcDialogPortal,
  IcDialogTitle,
} from "@pdpp/brand-react";
import { Input } from "@pdpp/operator-ui/ui/input";
import { useRouter } from "next/navigation";
import { type FormEvent, useState, useTransition } from "react";
import { Button } from "../../components/button.tsx";
import { Field } from "../../components/field.tsx";
import { requestOwnerAccountRecheck } from "../../components/owner-account-recheck.ts";
import { navTrail } from "../../components/navigation-trail.ts";
import { TaskPage } from "../../components/page-kinds.tsx";
import { requestOwnerPasswordWindowAction } from "../owner-password-first-setup-actions.ts";
import { CHOOSE_PASSWORD } from "../password-prompt.ts";
import { usePasswordWindow } from "../password-gate.ts";
import styles from "./before-invite-check.module.css";
import { checkFirstInvite, claimUnassigned } from "./people-actions.ts";
import {
  type CheckFirstInviteResult,
  type FirstInviteState,
  INVITE_DIALOG_PATH,
  PEOPLE_PATH,
  notYoursSentence,
  savedBeforeSignInSentence,
} from "./people-model.ts";

const PASSWORD_SET_FRAGMENT = "#before-invite-password-set";

type Names = { displayName: string; signInName: string };

/**
 * What a failed check left. `mine`: the server has only ever had this admin, so it can all be theirs ("Make them
 * mine"). `details`: the server's own list, for Technical details.
 */
type Left = { mine: boolean; sentence: string; details: string };

/**
 * The step before the first invitation: the admin's own password, then their sign-in name. Continue saves the
 * names and checks that everything here is theirs; the server makes what has no owner theirs on its own
 * (people-upgrade.ts), so a pass opens the invite form with nothing to read first. On a server that has only
 * ever had this admin, what is left can only be theirs: a panel says so, with one button that makes it theirs
 * and opens the invite form. A server that has had a second person never reaches this step (inviting stays
 * allowed once it was).
 */
export function BeforeInviteCheck({
  state,
  passwordSet,
  title,
}: {
  state: FirstInviteState;
  passwordSet: boolean;
  title: string;
}) {
  const router = useRouter();
  // Every answer replaces the typed names with the ones the server saved, so the page never shows a name the
  // server did not keep, and "Make them mine" sends the names the server last checked.
  const [names, setNames] = useState<Names>({
    // While no name is held, the field starts from the service's name for the admin; leaving it unchanged
    // keeps it the service's on the server, and typing over it makes it their own.
    displayName: state.displayName || state.serviceName || "",
    signInName: state.signInName ?? "",
  });
  const [checked, setChecked] = useState<Names>();
  // The admin's own name as the server last said it holds it. This step asks for a name only while it is empty:
  // a name is chosen once here and changed under Settings, never by this check.
  const [heldName, setHeldName] = useState(state.displayName ?? "");
  const [left, setLeft] = useState<Left>();
  const [panelOpen, setPanelOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();
  const { openWindow } = usePasswordWindow(
    requestOwnerPasswordWindowAction,
    () => router.refresh(),
    PASSWORD_SET_FRAGMENT
  );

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

  /** Take the server's answer: open the invite form on a pass, otherwise say what is left. */
  function answer(outcome: Extract<CheckFirstInviteResult, { ok: true }>) {
    const saved = {
      displayName: outcome.displayName,
      signInName: outcome.signInName ?? "",
    };
    setNames(saved);
    setChecked(saved);
    setHeldName(saved.displayName);
    // The name is saved: the account menu reads it again now, not at the next page load.
    requestOwnerAccountRecheck();
    if (outcome.invitingAllowed) {
      setPanelOpen(false);
      router.push(INVITE_DIALOG_PATH);
      return;
    }
    // The panel says exactly what the press would move, and only when the server offers it: never after a press,
    // never when nothing can be made the admin's. Otherwise what is left is said on the page.
    const plan = outcome.claimOffered ? outcome.claimPlan : null;
    const mine = plan !== null;
    setLeft({
      mine,
      sentence: plan ? savedBeforeSignInSentence(plan) : notYoursSentence(outcome.ownership?.unowned ?? {}),
      details: outcome.ownership?.summary ?? "",
    });
    setPanelOpen(mine);
  }

  function runCheck(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) {
      return;
    }
    setMessage("");
    startTransition(async () => {
      // Only while unnamed: a name another tab saved since this page loaded stays, and the answer shows it.
      const outcome = await checkFirstInvite(names.signInName, names.displayName, true).catch(() => ({
        ok: false as const,
        message: "Couldn’t check. Try again.",
      }));
      if (outcome.ok) {
        answer(outcome);
      } else {
        setMessage(outcome.message);
      }
    });
  }

  /** "Make them mine": the server makes what is left the admin's and checks again, under the names it checked. */
  function makeThemMine() {
    if (pending || !checked) {
      return;
    }
    const sent = checked;
    setMessage("");
    startTransition(async () => {
      const outcome = await claimUnassigned(sent).catch(() => ({
        ok: false as const,
        message: "Couldn’t make them yours. Try again.",
      }));
      if (outcome.ok) {
        answer(outcome);
        return;
      }
      setPanelOpen(false);
      if ("changed" in outcome && outcome.changed) {
        // Another page changed the names: show what the server holds; Continue checks them before anything else.
        setNames(outcome.changed);
        setHeldName(outcome.changed.displayName);
        setChecked(undefined);
        setLeft(undefined);
      }
      setMessage(outcome.message);
    });
  }

  return (
    <TaskPage technicalFold={left?.details ? <p>{left.details}</p> : undefined} title={title} trail={navTrail("/settings", { href: PEOPLE_PATH, label: "People" }, { label: title })}>
      {passwordSet ? (
        <form className="rr-g-form" onSubmit={runCheck}>
          <h2 className={styles.heading}>Choose your sign-in name</h2>
          <p>You type it when you sign in. Your password stays the same, and people here see your name.</p>
          {heldName === "" ? (
            <Field help="The invitation shows it." id="invite-display-name" label="Your name">
              <Input
                autoComplete="name"
                id="invite-display-name"
                maxLength={100}
                name="display-name"
                onChange={event =>
                  setNames(current => ({
                    ...current,
                    displayName: event.target.value,
                  }))
                }
                required
                value={names.displayName}
              />
            </Field>
          ) : null}
          <Field id="invite-sign-in-name" label="Your sign-in name">
            <Input
              autoCapitalize="none"
              autoComplete="username"
              id="invite-sign-in-name"
              maxLength={32}
              minLength={2}
              name="sign-in-name"
              onChange={event =>
                setNames(current => ({
                  ...current,
                  signInName: event.target.value,
                }))
              }
              required
              spellCheck={false}
              value={names.signInName}
            />
          </Field>
          {left && !left.mine ? <p role="status">{left.sentence}</p> : null}
          {message ? <p role="alert">{message}</p> : null}
          <div className="rr-g-form__submit">
            <Button disabled={pending} type="submit">
              {pending ? "Checking…" : "Continue"}
            </Button>
          </div>
        </form>
      ) : (
        <div className="rr-g-stack">
          <h2 className={styles.heading}>Choose a password first</h2>
          <p>You need a password before you invite someone.</p>
          <div className="rr-g-form__submit">
            <Button onClick={setPassword}>{CHOOSE_PASSWORD}</Button>
          </div>
          {message ? <p role="alert">{message}</p> : null}
        </div>
      )}
      <IcDialog onOpenChange={open => (pending ? undefined : setPanelOpen(open))} open={panelOpen}>
        <IcDialogPortal>
          <IcDialogBackdrop forceRender />
          <IcDialogPopup className={styles.panel} presentation="sheet">
            <IcDialogTitle>Already on this server</IcDialogTitle>
            <IcDialogDescription>{left?.sentence}</IcDialogDescription>
            <div className="rr-g-form__submit">
              <IcDialogClose disabled={pending} render={<Button tone="outlined" />}>
                Cancel
              </IcDialogClose>{" "}
              <Button disabled={pending} onClick={makeThemMine} type="button">
                {pending ? "Making them yours…" : "Make them mine"}
              </Button>
            </div>
          </IcDialogPopup>
        </IcDialogPortal>
      </IcDialog>
    </TaskPage>
  );
}
