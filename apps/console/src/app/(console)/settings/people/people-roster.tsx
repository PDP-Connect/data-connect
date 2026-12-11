"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { joinedThrough, noLongerIn, removeKeepsOut } from "pdpp-reference-implementation/people-admission-words";
import { NO_WAY_IN, removedPersonDateLine } from "pdpp-reference-implementation/sign-in-service-words";
import { PERSON_REMOVAL_RETENTION_DAYS } from "@pdpp/display/person-removal";
import { Menu } from "@base-ui/react/menu";
import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { useState } from "react";
import {
  IcDialog as Dialog,
  IcDialogBackdrop as DialogBackdrop,
  IcDialogDescription as DialogDescription,
  IcDialogPopup as DialogPopup,
  IcDialogPortal as DialogPortal,
  IcDialogTitle as DialogTitle,
} from "@pdpp/brand-react";
import { Button } from "../../components/button.tsx";
import { CopyField } from "../../components/copy-field.tsx";
import { CHANGE_NOT_SAVED, HELP_LINK_FAILED, helpActionLabel, helpLinkAddressGone, linkMadeSentence } from "../sign-in-help/sign-in-help-words.ts";
import { ListPage } from "../../components/page-kinds.tsx";
import { spaceWords } from "../space-used-words.ts";
import { type HelpSignInResult, type PeopleActionResult, type PeopleChange, type PeopleRosterModel, rosterOrder, signInWay } from "./people-model.ts";
import styles from "./people-roster.module.css";
import { personDate } from "../../history/day-cut.ts";
import { usePersonDate } from "../../history/person-date-context.tsx";

interface Props {
  cancelInvite: (id: string) => Promise<PeopleActionResult>;
  changePerson: (id: string, change: PeopleChange) => Promise<PeopleActionResult>;
  helpSignIn: (id: string) => Promise<HelpSignInResult>;
  inviteAction: ReactNode;
  /** Whether the admin can invite here: with sign-in off, `inviteAction` says how to turn it on instead. */
  inviteOffered: boolean;
  roster: PeopleRosterModel;
}

interface Confirmation {
  change: "pause" | "remove";
  id: string;
  name: string;
}

/** What pausing or removing a person does, said before the admin confirms it. */
export function confirmationWords(change: Confirmation["change"], name: string): string {
  return change === "pause"
    ? `${name} can’t sign in. Their data sources stop syncing, and their apps, scripts and devices lose access now. Nothing is deleted. You can let them back in any time.`
    : `Their data sources stop syncing, and their apps, scripts and devices lose access now. Their data here is deleted in ${PERSON_REMOVAL_RETENTION_DAYS} days. Until then you can bring them back.`;
}

const nameParts = /\s+/;

/** A person's picture from their sign-in service when one is stored, else their initials; a picture that fails to load falls back to the initials. */
export function PersonAvatar({ person }: { person: Pick<RosterPerson, "hasPicture" | "id" | "name"> }) {
  const [pictureFailed, setPictureFailed] = useState(false);
  if (person.hasPicture && !pictureFailed) {
    return (
      // Served by this install from the stored bytes, never hotlinked from the service.
      // eslint-disable-next-line @next/next/no-img-element
      <img
        alt={person.name}
        className={styles.avatarPicture}
        onError={() => setPictureFailed(true)}
        src={`/owner/people/${encodeURIComponent(person.id)}/picture`}
      />
    );
  }
  return (
    <span aria-hidden="true" className={styles.avatar}>
      {initials(person.name)}
    </span>
  );
}

function initials(name: string) {
  return name
    .split(nameParts)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
}

/** The line under a name: how the person is known at sign-in, the service's email then the sign-in name, each once. */
function SignInLine({ person }: { person: PeopleRosterModel["people"][number] }) {
  const name = person.signInName && person.signInName !== person.signInContact ? person.signInName : null;
  if (!person.signInContact && !name) return null;
  return (
    <p className={styles.signInName}>
      {person.signInContact ? <span className={styles.contact}>{person.signInContact}</span> : null}
      {person.signInContact && name ? " · " : null}
      {name}
    </p>
  );
}

/**
 * The method line and the space used: two items, never one string. The waiting words for a link no sign-in has
 * proven are inside the method sentence and nowhere else. On a phone the size sits beside the method when it fits and
 * drops whole to its own line when it does not; on a wider screen it is in its own column.
 */
function WaysAndSpace({ person, service, removalDate }: { person: RosterPerson; service: string | null | undefined; removalDate: string | null }) {
  const way = person.cantRestoreReason === "no_way_in"
    ? { words: NO_WAY_IN, waiting: null }
    : signInWay(person.signInWays, service);
  const removalLine = person.state === "being removed" ? removedPersonDateLine(removalDate, person) : "";
  return (
    <div className={styles.ways}>
      {way || removalLine ? (
        <div className={styles.method}>
          {way ? <p>{way.words}{way.waiting ? <> <span className={styles.waiting}>{way.waiting}</span></> : null}</p> : null}
          {removalLine ? <p>{removalLine}</p> : null}
        </div>
      ) : null}
      {/* No figure until every one of the person's data sources has been measured: a blank, never a partial number or a waiting word. The empty cell keeps the grid. */}
      <p className={styles.space}>
        {person.storageBytes === null ? null : (
          <>
            {/* The column heading names the figure on a desktop; a phone has no heading, so the figure says it. Nothing stored reads alone. */}
            {person.storageBytes > 0 ? <span className="sr-only max-sm:not-sr-only">Space used: </span> : null}
            {spaceWords(person.storageBytes)}
          </>
        )}
      </p>
    </div>
  );
}

function expiryLabel(expiresAt: number, now: number) {
  const days = Math.max(0, Math.ceil((expiresAt - now) / 86_400));
  if (days === 0) {
    return "Invited · expires today";
  }
  return `Invited · expires in ${days} ${days === 1 ? "day" : "days"}`;
}

type RosterPerson = PeopleRosterModel["people"][number];

interface MenuChoice {
  label: string;
  onChoose: () => void;
}

/** A row's "…" menu. A row's destructive action lives here, never as a button in the row. */
function ActionMenu({ label, choices, pending }: { label: string; choices: readonly MenuChoice[]; pending: boolean }) {
  return (
    <Menu.Root>
      <Menu.Trigger aria-label={label} className={styles.menuTrigger} disabled={pending} type="button">
        …
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="z-50" sideOffset={6}>
          <Menu.Popup className={styles.menuPopup}>
            {choices.map((choice) => (
              <Menu.Item className={styles.menuItem} key={choice.label} onClick={choice.onChoose}>
                {choice.label}
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** "Let back in" is the one visible action for a paused person; everything else is in the menu. */
function PersonActions({
  person,
  pending,
  onChange,
  onHelp,
}: {
  person: RosterPerson;
  pending: boolean;
  onChange: (change: PeopleChange) => void;
  onHelp: () => void;
}) {
  if (person.current) {
    return null;
  }
  const label = `More actions for ${person.name}`;
  if (person.state === "active") {
    return (
      <ActionMenu
        choices={[
          {
            label: person.role === "admin" ? "Remove admin" : "Make admin",
            onChoose: () => onChange(person.role === "admin" ? "remove-admin" : "make-admin"),
          },
          // Only for a person who turned on admin help (DESIGN-DRAFT3 §B).
          ...(person.canHelpSignIn ? [{ label: helpActionLabel(person.name), onChoose: onHelp }] : []),
          { label: "Pause", onChoose: () => onChange("pause") },
          { label: "Remove", onChoose: () => onChange("remove") },
        ]}
        label={label}
        pending={pending}
      />
    );
  }
  const restore = person.canRestore && person.restoreDeadlinePassed !== true ? (
    <Button disabled={pending} onClick={() => onChange("restore")} tone="outlined">
      {person.state === "paused" ? "Let back in" : "Bring back"}
    </Button>
  ) : null;
  if (person.state === "being removed") {
    return person.cantRestoreReason === "no_way_in" ? null : restore;
  }
  return (
    <>
      {restore}
      <ActionMenu choices={[{ label: "Remove", onChoose: () => onChange("remove") }]} label={label} pending={pending} />
    </>
  );
}

export function PeopleRoster({ roster, inviteAction, inviteOffered, changePerson, cancelInvite, helpSignIn }: Props) {
  const router = useRouter();
  const { language, zone } = usePersonDate();
  // An instant from the server, in the page's language and zone: "Dec 8", with the year when it is not this one.
  const shortDate = (at: string | number) => personDate(at, zone, language, roster.now * 1000);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [helpLink, setHelpLink] = useState<{ name: string; link: string }>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string>();

  async function run(action: () => Promise<PeopleActionResult>) {
    if (pending) {
      return;
    }
    setPending(true);
    setFailure(undefined);
    let result: PeopleActionResult;
    try {
      result = await action();
    } catch {
      result = { ok: false, message: CHANGE_NOT_SAVED };
    }
    setPending(false);
    if (result.ok) {
      setConfirmation(undefined);
      router.refresh();
    } else {
      setFailure(result.message);
    }
  }

  async function makeHelpLink(person: PeopleRosterModel["people"][number]) {
    if (pending) {
      return;
    }
    setPending(true);
    setFailure(undefined);
    try {
      const result = await helpSignIn(person.id);
      if (result.ok) {
        setHelpLink({ name: person.name, link: result.link });
      } else {
        setFailure("addressGone" in result ? helpLinkAddressGone(person.name) : result.message);
      }
    } catch {
      setFailure(HELP_LINK_FAILED);
    } finally {
      setPending(false);
    }
  }

  function choose(person: PeopleRosterModel["people"][number], change: PeopleChange) {
    setFailure(undefined);
    if (change === "pause" || change === "remove") {
      setConfirmation({ id: person.id, name: person.name, change });
      return;
    }
    return run(() => changePerson(person.id, change));
  }

  const confirm = confirmation;
  let confirmCopy = confirm ? confirmationWords(confirm.change, confirm.name) : "";
  if (confirm && confirm.change !== "pause") {
    const service = roster.people.find((person) => person.id === confirm.id)?.signInService;
    if (service) confirmCopy = `${confirmCopy} ${removeKeepsOut(service)}`;
  }

  const alone = roster.people.length === 1 && roster.invites.length === 0;
  return (
    <ListPage action={alone ? undefined : inviteAction} title="People">
      <section aria-label="People" className={styles.roster}>
        <div aria-hidden="true" className={styles.tableHead}>
          <span>Name</span>
          <span>Space used</span>
          <span />
        </div>
        <ul className={styles.people}>
          {rosterOrder(roster.people).map((person) => (
            <li className={styles.person} data-state={person.state} key={person.id}>
              <div className={styles.identity}>
                <PersonAvatar person={person} />
                <div className={styles.nameBlock}>
                  <p className={styles.name}>
                    {person.name}
                    {person.current ? <span className={styles.badge}>You</span> : null}
                    {person.role === "admin" ? (
                      <span className={styles.badge}>Admin</span>
                    ) : null}
                    {person.state === "paused" ? <span className={styles.badge}>Paused</span> : null}
                    {person.state === "being removed" ? <span className={styles.badge}>Being removed</span> : null}
                  </p>
                  <SignInLine person={person} />
                  {person.joinedThroughService ? (
                    <p className={styles.signInName}>{joinedThrough(person.joinedThroughService.service, shortDate(person.joinedThroughService.at))}</p>
                  ) : null}
                  {person.noLongerIn ? (
                    <p className={styles.signInName}>{noLongerIn(person.noLongerIn.groups, shortDate(person.noLongerIn.since))}</p>
                  ) : null}
                </div>
              </div>
              <WaysAndSpace
                person={person}
                removalDate={person.deletesAt === undefined ? null : shortDate(person.deletesAt * 1000)}
                service={roster.activeSignInService}
              />
              <div className={styles.actions}>
                <PersonActions
                  onChange={(change) => choose(person, change)}
                  onHelp={() => void makeHelpLink(person)}
                  pending={pending}
                  person={person}
                />
              </div>
            </li>
          ))}
        </ul>
      </section>
      {alone ? (
        <div className="rr-g-stack">
          {inviteOffered ? (
            <p>Invite someone to keep their own data here. You can’t see theirs and they can’t see yours in DataConnect.</p>
          ) : null}
          {inviteAction}
        </div>
      ) : null}
      {failure && !confirm ? (
        <p className={styles.failure} role="alert">
          {failure}
        </p>
      ) : null}
      {roster.invites.length ? (
        <section aria-labelledby="people-invitations-title" className={styles.invitations}>
          <h2 id="people-invitations-title">Invitations</h2>
          <ul className={styles.invites}>
            {roster.invites.map((invite) => (
              <li className={styles.invite} key={invite.id}>
                <div>
                  <p className={styles.name}>{invite.name}</p>
                  <p className={styles.signInName}>{expiryLabel(invite.expiresAt, roster.now)}</p>
                </div>
                <ActionMenu
                  choices={[{ label: "Cancel invitation", onChoose: () => run(() => cancelInvite(invite.id)) }]}
                  label={`More actions for the invitation to ${invite.name}`}
                  pending={pending}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setHelpLink(undefined);
          }
        }}
        open={helpLink !== undefined}
      >
        <DialogPortal>
          <DialogBackdrop forceRender />
          <DialogPopup presentation="sheet">
            <DialogTitle>{helpLink ? helpActionLabel(helpLink.name) : "Help sign in again"}</DialogTitle>
            <DialogDescription>{helpLink ? linkMadeSentence(helpLink.name) : ""}</DialogDescription>
            {helpLink ? <CopyField label="Link" value={helpLink.link} /> : null}
            <div className={styles.dialogActions}>
              <Button onClick={() => setHelpLink(undefined)} tone="filled" type="button">
                Done
              </Button>
            </div>
          </DialogPopup>
        </DialogPortal>
      </Dialog>
      <Dialog
        onOpenChange={(open) => {
          if (!(open || pending)) {
            setConfirmation(undefined);
          }
        }}
        open={confirm !== undefined}
      >
        <DialogPortal>
          <DialogBackdrop forceRender />
          <DialogPopup presentation="sheet">
            <DialogTitle>
              {confirm ? `${confirm.change === "pause" ? "Pause" : "Remove"} ${confirm.name}?` : "Confirm change"}
            </DialogTitle>
            <DialogDescription>{confirmCopy}</DialogDescription>
            {confirm?.change === "remove" ? (
              <DialogDescription className={styles.backupCopy}>
                Backups of this server may still hold their data until they are replaced. Apps that already received
                their data keep their copies.
              </DialogDescription>
            ) : null}
            {failure ? (
              <p className={styles.failure} role="alert">
                {failure}
              </p>
            ) : null}
            <div className={styles.dialogActions}>
              <Button disabled={pending} onClick={() => setConfirmation(undefined)} tone="outlined" type="button">
                Cancel
              </Button>
              <Button
                disabled={!confirm || pending}
                onClick={() => (confirm ? run(() => changePerson(confirm.id, confirm.change)) : undefined)}
                tone={confirm?.change === "remove" ? "danger" : "filled"}
                type="button"
              >
                {confirm ? `${confirm.change === "pause" ? "Pause" : "Remove"} ${confirm.name}` : "Confirm"}
              </Button>
            </div>
          </DialogPopup>
        </DialogPortal>
      </Dialog>
    </ListPage>
  );
}
