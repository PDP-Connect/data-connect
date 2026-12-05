"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useRef, useState, useTransition } from "react";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogDescription,
  DialogPopup,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
} from "../../../../components/ui/dialog.tsx";
import { Button, buttonClass } from "../../components/button.tsx";
import { CopyField } from "../../components/copy-field.tsx";
import { Field } from "../../components/field.tsx";
import { createInvite } from "./people-actions.ts";
import { BEFORE_INVITE_PATH, PEOPLE_PATH } from "./people-model.ts";

type InviteStep =
  | { kind: "closed" }
  | { kind: "remote-access" }
  | { kind: "name" }
  | { kind: "link"; name: string; link: string };

const whitespace = /\s+/;

/** The mock addresses the invitee by first name: "Invite Alex", "Send it only to Alex." */
function firstName(name: string) {
  return name.split(whitespace)[0] || name;
}

/**
 * The Invite control. Until the first-invite check has passed it leads to that check's page; after
 * that it opens the invitation dialog. `startOpen` opens the dialog on arrival, for the check's own
 * "Invite someone" button.
 */
export function PeopleInvite({
  invitingAllowed,
  desktop,
  canInvite,
  outside,
  startOpen,
}: {
  invitingAllowed: boolean;
  desktop: boolean;
  canInvite: boolean;
  outside: boolean;
  startOpen: boolean;
}) {
  const router = useRouter();
  const sentInvitation = useRef(false);
  const opening: InviteStep = canInvite ? { kind: "name" } : { kind: "remote-access" };
  const [step, setStep] = useState<InviteStep>(startOpen && invitingAllowed ? opening : { kind: "closed" });
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (startOpen) {
      window.history.replaceState(null, "", PEOPLE_PATH);
    }
  }, [startOpen]);

  if (!invitingAllowed) {
    return (
      <Link className={buttonClass({ tone: "filled" })} href={BEFORE_INVITE_PATH}>
        Invite someone
      </Link>
    );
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
    } else {
      setStep(opening);
    }
  }

  function makeLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) {
      return;
    }
    const name = String(new FormData(event.currentTarget).get("invite-name") ?? "").trim();
    setMessage("");
    // Refresh only after closing. The solo header moves once the invitation exists.
    sentInvitation.current = true;
    startTransition(async () => {
      const result = await createInvite(name).catch(() => ({
        ok: false as const,
        message: "Couldn’t confirm that the link was made. Close this and check Invitations before trying again.",
      }));
      if (result.ok) {
        setStep({ kind: "link", name, link: result.link });
      } else {
        setMessage(result.message);
      }
    });
  }

  return (
    <Dialog onOpenChange={changeOpen} open={step.kind !== "closed"}>
      <DialogTrigger render={<Button />}>Invite someone</DialogTrigger>
      <DialogPortal>
        <DialogBackdrop />
        <DialogPopup>
          <DialogTitle>{step.kind === "link" ? `Invite ${firstName(step.name)}` : "Invite someone"}</DialogTitle>
          <InvitePanel desktop={desktop} hasOutsideAddress={outside} makeLink={makeLink} pending={pending} step={step} />
          {message ? <p role="alert">{message}</p> : null}
        </DialogPopup>
      </DialogPortal>
    </Dialog>
  );
}

interface InvitePanelProps {
  desktop: boolean;
  hasOutsideAddress: boolean;
  makeLink: (event: FormEvent<HTMLFormElement>) => void;
  pending: boolean;
  step: InviteStep;
}

function InvitePanel({ step, hasOutsideAddress, desktop, pending, makeLink }: InvitePanelProps) {
  switch (step.kind) {
    case "remote-access":
      return (
        <>
          <DialogDescription>
            This DataConnect runs on this computer. Set up an address other devices can open before you make a link.
          </DialogDescription>
          <DialogClose render={<Button tone="outlined" />}>Cancel</DialogClose>{" "}
          <Link className={buttonClass({ tone: "filled" })} href="/settings/remote-access">
            Remote access
          </Link>
        </>
      );
    case "name":
      return (
        <>
          {desktop ? <p>This DataConnect runs on this computer. Others can use it while this computer is on.</p> : null}
          {hasOutsideAddress ? null : (
            <DialogDescription>
              Remote access is not turned on. Other people can only reach this DataConnect on your home network.{" "}
              <Link href="/settings/remote-access">Remote access</Link>
            </DialogDescription>
          )}
          <form className="rr-g-form" onSubmit={makeLink}>
            <Field id="invite-person-name" label="Name">
              <input autoComplete="off" id="invite-person-name" maxLength={100} name="invite-name" required />
            </Field>
            <div className="rr-g-form__submit">
              <DialogClose disabled={pending} render={<Button tone="outlined" />}>
                Cancel
              </DialogClose>{" "}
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
          <DialogDescription>Send it only to {firstName(step.name)}.</DialogDescription>
          <CopyField label="Invite link" value={step.link} />
          <p>This link works once and expires in 7 days.</p>
          <DialogClose render={<Button />}>Done</DialogClose>
        </>
      );
    default:
      return null;
  }
}
