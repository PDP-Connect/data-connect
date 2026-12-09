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
  IcDialogTrigger,
  IcInput,
} from "@pdpp/brand-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useRef, useState, useTransition } from "react";
import { Button, buttonClass } from "../../components/button.tsx";
import { CopyField } from "../../components/copy-field.tsx";
import { Field } from "../../components/field.tsx";
import { recheckOwnerAccount } from "../../components/owner-account-context.ts";
import { requestOwnerPasswordWindowAction } from "../owner-password-first-setup-actions.ts";
import { usePasswordWindow } from "../password-gate.ts";
import { checkFirstInvite, createInvite } from "./people-actions.ts";
import type { FirstInviteState, InviterNamed } from "./people-model.ts";

type InviteStep =
  | { kind: "closed" }
  | { kind: "password" }
  | { kind: "remote-access" }
  | { kind: "check"; result?: string }
  | { kind: "ready"; summary: string }
  | { kind: "name" }
  | { kind: "link"; name: string; link: string };

export function PeopleInvite({
  state,
  desktop,
  passwordSet,
  canInvite,
  outside,
}: {
  state: FirstInviteState;
  desktop: boolean;
  passwordSet: boolean;
  canInvite: boolean;
  outside: boolean;
}) {
  const router = useRouter();
  const sentInvitation = useRef(false);
  const [step, setStep] = useState<InviteStep>({ kind: "closed" });
  const [checked, setChecked] = useState(false);
  // An invitation shows who sent it: an admin with no name of their own is asked for it in the step they are on. An
  // older server sends no yourName and does not require one, so nothing is asked.
  const [named, setNamed] = useState(state.yourName !== null);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();
  const title = inviteTitle(step);
  const { openWindow } = usePasswordWindow(
    requestOwnerPasswordWindowAction,
    () => changeOpen(true),
    "#people-invite-password-set"
  );

  async function setPassword() {
    try {
      const result = await openWindow();
      if (!result.ok) {
        setMessage(result.message);
      }
    } catch {
      setMessage("Couldn’t open the password window. Try again.");
    }
  }

  function changeOpen(open: boolean) {
    if (pending) {
      return;
    }
    setMessage("");
    if (!open) {
      setStep({ kind: "closed" });
      if (sentInvitation.current) {
        sentInvitation.current = false;
        router.refresh();
      }
    } else if (!(passwordSet || state.invitingAllowed || checked)) {
      setStep({ kind: "password" });
    } else if (!canInvite) {
      setStep({ kind: "remote-access" });
    } else if (state.invitingAllowed || checked) {
      setStep({ kind: "name" });
    } else {
      setStep({ kind: "check" });
    }
  }

  function runCheck(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) {
      return;
    }
    const form = new FormData(event.currentTarget);
    const name = String(form.get("sign-in-name") ?? "");
    const yourName = askedName(form);
    setMessage("");
    startTransition(async () => {
      const result = await checkFirstInvite(name, yourName).catch(() => ({
        ok: false as const,
        message: "Couldn’t check. Try again.",
      }));
      nameDone(result);
      if (!result.ok) {
        setMessage(result.message);
      } else if (result.invitingAllowed) {
        setChecked(true);
        setStep({ kind: "ready", summary: result.ownership?.summary ?? "Everything here is yours." });
      } else {
        setStep({ kind: "check", result: result.ownership?.summary ?? "Inviting is off until this is fixed." });
      }
    });
  }

  function makeLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) {
      return;
    }
    const form = new FormData(event.currentTarget);
    const name = String(form.get("invite-name") ?? "").trim();
    const yourName = askedName(form);
    setMessage("");
    // Refresh only after closing. The solo header moves once the invitation exists.
    sentInvitation.current = true;
    startTransition(async () => {
      const result = await createInvite(name, yourName).catch(() => ({
        ok: false as const,
        message: "Couldn’t confirm that the link was made. Close this and check Invitations before trying again.",
      }));
      nameDone(result);
      if (result.ok) {
        setStep({ kind: "link", name, link: result.link });
      } else {
        setMessage(result.message);
      }
    });
  }

  /** The admin's own name from the form, when the step asked for it. */
  function askedName(form: FormData): string | undefined {
    return named ? undefined : String(form.get("your-name") ?? "");
  }

  /**
   * The step's "Your name" part is done even when the rest failed: the name was saved, or one chosen since the dialog
   * opened was found and the message names it. Stop asking, and let the account menu show it.
   */
  function nameDone(result: { ok: boolean } & InviterNamed) {
    if (result.inviterNamed) {
      setNamed(true);
      recheckOwnerAccount();
    }
  }

  return (
    <IcDialog onOpenChange={changeOpen} open={step.kind !== "closed"}>
      <IcDialogTrigger render={<Button />}>Invite someone</IcDialogTrigger>
      <IcDialogPortal>
        <IcDialogBackdrop />
        <IcDialogPopup>
          <IcDialogTitle>{title}</IcDialogTitle>
          <InvitePanel
            desktop={desktop}
            hasOutsideAddress={outside}
            askName={!named}
            makeLink={makeLink}
            openInvite={() => setStep({ kind: "name" })}
            pending={pending}
            runCheck={runCheck}
            setPassword={setPassword}
            signInName={state.signInName}
            step={step}
          />
          {message ? <p role="alert">{message}</p> : null}
        </IcDialogPopup>
      </IcDialogPortal>
    </IcDialog>
  );
}

function inviteTitle(step: InviteStep) {
  switch (step.kind) {
    case "password":
    case "check":
    case "ready":
      return "Before you invite someone";
    case "link":
      return `Invite ${step.name}`;
    default:
      return "Invite someone";
  }
}

interface InvitePanelProps {
  askName: boolean;
  desktop: boolean;
  hasOutsideAddress: boolean;
  makeLink: (event: FormEvent<HTMLFormElement>) => void;
  openInvite: () => void;
  pending: boolean;
  runCheck: (event: FormEvent<HTMLFormElement>) => void;
  setPassword: () => Promise<void>;
  signInName: string | null;
  step: InviteStep;
}

/** "Your name", asked of an admin who has none, in the same form as the step's other fields. */
function YourNameField() {
  return (
    <Field help="Shown on the invitations you send." id="invite-your-name" label="Your name">
      <IcInput autoComplete="name" id="invite-your-name" maxLength={100} name="your-name" required />
    </Field>
  );
}

function InvitePanel({
  askName,
  step,
  signInName,
  hasOutsideAddress,
  desktop,
  pending,
  runCheck,
  makeLink,
  openInvite,
  setPassword,
}: InvitePanelProps) {
  switch (step.kind) {
    case "remote-access":
      return (
        <>
          <IcDialogDescription>
            Other people cannot reach this DataConnect yet. Turn on remote access first.
          </IcDialogDescription>
          <IcDialogClose render={<Button tone="outlined" />}>Cancel</IcDialogClose>{" "}
          <Link className={buttonClass({ tone: "filled" })} href="/settings/remote-access">
            Remote access
          </Link>
        </>
      );
    case "password":
      return (
        <>
          <IcDialogDescription>Choose your own password before inviting someone.</IcDialogDescription>
          <Button onClick={setPassword}>Set a password</Button>
        </>
      );
    case "check":
      return (
        <>
          <IcDialogDescription>
            Every data source, record, app, token, collector, schedule and alert must belong to you.
          </IcDialogDescription>
          <form className="rr-g-form" onSubmit={runCheck}>
            {askName ? <YourNameField /> : null}
            <Field
              help="You’ll type this when you sign in. Your password stays the same."
              id="invite-sign-in-name"
              label="Your sign-in name"
            >
              <input
                autoComplete="username"
                autoCapitalize="none"
                defaultValue={signInName ?? ""}
                id="invite-sign-in-name"
                maxLength={32}
                minLength={2}
                name="sign-in-name"
                required
                spellCheck={false}
              />
            </Field>
            {step.result ? <p role="status">{step.result}</p> : null}
            <Button disabled={pending} type="submit">
              {pending ? "Checking…" : "Check what is already here"}
            </Button>
          </form>
        </>
      );
    case "ready":
      return (
        <>
          <IcDialogDescription>{step.summary}</IcDialogDescription>
          <Button onClick={openInvite}>Invite someone</Button>
        </>
      );
    case "name":
      return (
        <>
          {desktop ? <p>This DataConnect runs on this computer. Others can use it while this computer is on.</p> : null}
          {hasOutsideAddress ? null : (
            <IcDialogDescription>
              Other people can only reach this DataConnect from the same network.{" "}
              <Link href="/settings/remote-access">Remote access</Link>
            </IcDialogDescription>
          )}
          <form className="rr-g-form" onSubmit={makeLink}>
            {askName ? <YourNameField /> : null}
            <Field id="invite-person-name" label="Name">
              <input autoComplete="off" id="invite-person-name" maxLength={100} name="invite-name" required />
            </Field>
            <div className="rr-g-form__submit">
              <IcDialogClose disabled={pending} render={<Button tone="outlined" />}>
                Cancel
              </IcDialogClose>{" "}
              <Button disabled={pending} type="submit">
                {pending ? "Making link…" : "Make invite link"}
              </Button>
            </div>
          </form>
        </>
      );
    case "link":
      return (
        <>
          <IcDialogDescription>Send it only to {step.name}.</IcDialogDescription>
          <CopyField label="Invite link" value={step.link} />
          <p>This link works once and expires in 7 days.</p>
          <IcDialogClose render={<Button />}>Done</IcDialogClose>
        </>
      );
    default:
      return null;
  }
}
