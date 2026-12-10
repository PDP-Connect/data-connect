"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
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
import { Button, buttonClass } from "../../components/button.tsx";
import { CopyField } from "../../components/copy-field.tsx";
import { Field } from "../../components/field.tsx";
import { keepInviteAttempt, readInviteAttempts, settleInviteAttempt, useInviteAttempts } from "./invite-attempt.ts";
import { createInvite } from "./people-actions.ts";
import { BEFORE_INVITE_PATH, type CreateInvitationResult, UNCONFIRMED_INVITE_WORDS } from "./people-model.ts";

type InviteStep =
  | { kind: "closed" }
  | { kind: "remote-access" }
  | { kind: "name" }
  | { kind: "link"; name: string; link: string };

const whitespace = /\s+/;

const INVITE_PARAMETER = "invite";

/** One key per attempt at making an invitation; the server returns the same invitation for the same key. */
function newAttemptKey() {
  // crypto.randomUUID exists only in secure contexts: over plain http on a LAN address (a supported
  // self-host setup) it is undefined. getRandomValues exists everywhere; 16 bytes keep the key at 128 bits.
  if (typeof crypto.randomUUID === "function") {
    return `attempt-${crypto.randomUUID()}`;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `attempt-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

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
  inviterId,
  outside,
  startOpen,
}: {
  invitingAllowed: boolean;
  desktop: boolean;
  canInvite: boolean;
  /** The signed-in admin: their unconfirmed attempt is kept under this id. */
  inviterId: string;
  outside: boolean;
  startOpen: boolean;
}) {
  const router = useRouter();
  const sentInvitation = useRef(false);
  const opening: InviteStep = canInvite ? { kind: "name" } : { kind: "remote-access" };
  const [step, setStep] = useState<InviteStep>(startOpen && invitingAllowed ? opening : { kind: "closed" });
  const [message, setMessage] = useState("");
  // An attempt whose answer was lost may have made an invitation. Its key lives outside this box
  // (invite-attempt.ts), so closing the box, the box moving to the page header once an invitation exists,
  // or a reload cannot lose it, and trying again with that name returns that invitation, with the same
  // link, instead of making a second one. Another name is a different invitation with its own key, kept
  // beside the first: the first name's key is still there when the admin comes back to it. An invitation
  // that was made is not cancelled either: it stays pending under Invitations (the list is refreshed when
  // this box closes) until the admin cancels it, so nothing is revoked unseen.
  const attempts = useInviteAttempts(inviterId);
  const latest = attempts.at(-1) ?? null;
  const [pending, startTransition] = useTransition();
  const unconfirmed = latest !== null && !pending;

  useEffect(() => {
    if (startOpen) {
      window.history.replaceState(null, "", withoutInviteParameter(window.location.href));
    }
  }, [startOpen]);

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
    const resumed = readInviteAttempts(inviterId).find((kept) => kept.name === name) ?? null;
    const current = resumed ?? { key: newAttemptKey(), name };
    keepInviteAttempt(inviterId, current);
    startTransition(async () => {
      const result: CreateInvitationResult = await createInvite(name, current.key).catch(() => ({
        ok: false as const,
        message: UNCONFIRMED_INVITE_WORDS,
        ambiguous: true as const,
      }));
      // Every outcome below is this attempt's: it settles only the entry sent with this key.
      if (result.ok) {
        settleInviteAttempt(inviterId, current.key);
        setStep({ kind: "link", name, link: result.link });
        return;
      }
      setMessage(result.message);
      // Settled when the outcome is known: the invitation this key made was cancelled or used since (the next
      // press makes a new one), or this press started the attempt and was refused, so nothing was sent before
      // it. A refusal of a resumed attempt (for example the shareable address is unavailable for now) says
      // nothing about the earlier send whose answer was lost, so its key stays for the next press.
      if (result.closed || !(result.ambiguous || resumed)) {
        settleInviteAttempt(inviterId, current.key);
      }
    });
  }

  return invitingAllowed ? (
    <IcDialog onOpenChange={changeOpen} open={step.kind !== "closed"}>
      <IcDialogTrigger render={<Button />}>Invite someone</IcDialogTrigger>
      <IcDialogPortal>
        <IcDialogBackdrop forceRender />
        <IcDialogPopup presentation="sheet">
          <IcDialogTitle>{step.kind === "link" ? `Invite ${firstName(step.name)}` : "Invite someone"}</IcDialogTitle>
          <InvitePanel
            attemptName={latest?.name ?? ""}
            desktop={desktop}
            hasOutsideAddress={outside}
            makeLink={makeLink}
            pending={pending}
            step={step}
            unconfirmed={unconfirmed}
          />
          {message || unconfirmed ? <p role="alert">{message || UNCONFIRMED_INVITE_WORDS}</p> : null}
          {step.kind === "name" && attempts.length > 1 ? (
            <p>Also not confirmed: {attempts.slice(0, -1).map((kept) => kept.name).join(", ")}.</p>
          ) : null}
        </IcDialogPopup>
      </IcDialogPortal>
    </IcDialog>
  ) : (
    <Link className={buttonClass({ tone: "filled" })} href={BEFORE_INVITE_PATH}>
      Invite someone
    </Link>
  );
}

/** "Share" opens the device's own share sheet. It is absent where the browser has none. */
function subscribeNever() {
  return () => undefined;
}

function hasShareSheet() {
  return typeof navigator.share === "function";
}

function ShareLink({ link, name }: { link: string; name: string }) {
  const available = useSyncExternalStore(subscribeNever, hasShareSheet, () => false);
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
  attemptName: string;
  desktop: boolean;
  hasOutsideAddress: boolean;
  makeLink: (event: FormEvent<HTMLFormElement>) => void;
  pending: boolean;
  step: InviteStep;
  unconfirmed: boolean;
}

function InvitePanel({ step, hasOutsideAddress, desktop, pending, makeLink, unconfirmed, attemptName }: InvitePanelProps) {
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
            <Field id="invite-person-name" label="Name">
              <IcInput
                autoComplete="off"
                defaultValue={attemptName}
                id="invite-person-name"
                maxLength={100}
                name="invite-name"
                required
                unstyled
              />
            </Field>
            <div className="rr-g-form__submit">
              <IcDialogClose disabled={pending} render={<Button tone="outlined" />}>
                Cancel
              </IcDialogClose>{" "}
              <Button disabled={pending} type="submit">
                {pending ? "Making link…" : unconfirmed ? "Try again" : "Make invite link"}
              </Button>
            </div>
          </form>
        </>
      );
    case "link":
      return (
        <>
          <IcDialogDescription>Send it only to {firstName(step.name)}.</IcDialogDescription>
          <CopyField label="Invite link" value={step.link} />
          <p>This link works once and expires in 7 days.</p>
          <div className="rr-g-form__submit">
            <ShareLink link={step.link} name={firstName(step.name)} />
            <IcDialogClose render={<Button />}>Done</IcDialogClose>
          </div>
        </>
      );
    default:
      return null;
  }
}
