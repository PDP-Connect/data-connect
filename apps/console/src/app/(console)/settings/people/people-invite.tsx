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
import { createInvite, listInviteIds } from "./people-actions.ts";
import { BEFORE_INVITE_PATH, UNCONFIRMED_INVITE_WORDS } from "./people-model.ts";

type InviteStep =
  | { kind: "closed" }
  | { kind: "remote-access" }
  | { kind: "name" }
  | { kind: "link"; name: string; link: string };

const whitespace = /\s+/;

const INVITE_PARAMETER = "invite";

/** The address without `invite=1`, keeping every other parameter and the hash. */
export function withoutInviteParameter(href: string): string {
  const url = new URL(href);
  url.searchParams.delete(INVITE_PARAMETER);
  return `${url.pathname}${url.search}${url.hash}`;
}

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
  knownInviteIds,
}: {
  invitingAllowed: boolean;
  desktop: boolean;
  canInvite: boolean;
  outside: boolean;
  startOpen: boolean;
  /** The invitations that existed when this page was drawn. */
  knownInviteIds: readonly string[];
}) {
  const router = useRouter();
  const sentInvitation = useRef(false);
  const opening: InviteStep = canInvite ? { kind: "name" } : { kind: "remote-access" };
  const [step, setStep] = useState<InviteStep>(startOpen && invitingAllowed ? opening : { kind: "closed" });
  const [message, setMessage] = useState("");
  // Set when an attempt may have made an invitation we never saw. "Make invite link" stays off until
  // Invitations has been read again; the server's create route takes no idempotency key.
  const [unconfirmed, setUnconfirmed] = useState(false);
  const idsBeforeAttempt = useRef<readonly string[]>(knownInviteIds);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (startOpen) {
      window.history.replaceState(null, "", withoutInviteParameter(window.location.href));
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
      setUnconfirmed(false);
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
    if (unconfirmed) {
      return;
    }
    const name = String(new FormData(event.currentTarget).get("invite-name") ?? "").trim();
    setMessage("");
    // Refresh only after closing. The solo header moves once the invitation exists.
    sentInvitation.current = true;
    idsBeforeAttempt.current = knownInviteIds;
    startTransition(async () => {
      const result = await createInvite(name).catch(() => ({
        ok: false as const,
        message: UNCONFIRMED_INVITE_WORDS,
        ambiguous: true as const,
      }));
      if (result.ok) {
        setStep({ kind: "link", name, link: result.link });
        return;
      }
      setMessage(result.message);
      if (result.ambiguous) {
        setUnconfirmed(true);
      }
    });
  }

  /** Read Invitations again: make the button live only if the unconfirmed attempt made nothing. */
  function checkInvitations() {
    if (pending) {
      return;
    }
    startTransition(async () => {
      const result = await listInviteIds().catch(() => ({ ok: false as const, message: "Couldn’t read Invitations. Try again." }));
      if (!result.ok) {
        setMessage(result.message);
        return;
      }
      const before = new Set(idsBeforeAttempt.current);
      if (result.ids.some((id) => !before.has(id))) {
        setUnconfirmed(false);
        setStep({ kind: "closed" });
        router.refresh();
        return;
      }
      setUnconfirmed(false);
      setMessage("No invitation was made. You can make the link again.");
    });
  }

  return (
    <Dialog onOpenChange={changeOpen} open={step.kind !== "closed"}>
      <DialogTrigger render={<Button />}>Invite someone</DialogTrigger>
      <DialogPortal>
        <DialogBackdrop forceRender />
        <DialogPopup>
          <DialogTitle>{step.kind === "link" ? `Invite ${firstName(step.name)}` : "Invite someone"}</DialogTitle>
          <InvitePanel
            checkInvitations={checkInvitations}
            desktop={desktop}
            hasOutsideAddress={outside}
            makeLink={makeLink}
            pending={pending}
            step={step}
            unconfirmed={unconfirmed}
          />
          {message ? <p role="alert">{message}</p> : null}
        </DialogPopup>
      </DialogPortal>
    </Dialog>
  );
}

/** "Share" opens the device's own share sheet. It is absent where the browser has none. */
function ShareLink({ link, name }: { link: string; name: string }) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    setAvailable(typeof navigator.share === "function");
  }, []);
  if (!available) {
    return null;
  }
  return (
    <Button
      onClick={() => {
        navigator.share({ title: `Invite ${name}`, url: link }).catch(() => undefined);
      }}
      tone="outlined"
      type="button"
    >
      Share
    </Button>
  );
}

interface InvitePanelProps {
  checkInvitations: () => void;
  desktop: boolean;
  hasOutsideAddress: boolean;
  makeLink: (event: FormEvent<HTMLFormElement>) => void;
  pending: boolean;
  step: InviteStep;
  unconfirmed: boolean;
}

function InvitePanel({ step, hasOutsideAddress, desktop, pending, makeLink, unconfirmed, checkInvitations }: InvitePanelProps) {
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
              {unconfirmed ? (
                <>
                  <Button disabled={pending} onClick={checkInvitations} tone="outlined" type="button">
                    {pending ? "Checking…" : "Check Invitations"}
                  </Button>{" "}
                </>
              ) : null}
              <Button disabled={pending || unconfirmed} type="submit">
                {pending && !unconfirmed ? "Making link…" : "Make invite link"}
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
          <div className="rr-g-form__submit">
            <ShareLink link={step.link} name={firstName(step.name)} />
            <DialogClose render={<Button />}>Done</DialogClose>
          </div>
        </>
      );
    default:
      return null;
  }
}
