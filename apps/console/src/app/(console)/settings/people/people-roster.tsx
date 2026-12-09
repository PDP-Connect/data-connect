"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { joinedThrough, noLongerIn, removeKeepsOut } from "pdpp-reference-implementation/people-admission-words";
import { Menu } from "@base-ui/react/menu";
import { formatStorageBytes } from "@pdpp/operator-ui/lib/storage-footprint";
import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { useState } from "react";
import {
  Dialog,
  DialogBackdrop,
  DialogDescription,
  DialogPopup,
  DialogPortal,
  DialogTitle,
} from "../../../../components/ui/dialog.tsx";
import { Button } from "../../components/button.tsx";
import { ListPage } from "../../components/page-kinds.tsx";
import { personDate } from "../../history/day-cut.ts";
import { usePersonDate } from "../../history/person-date-context.tsx";
import type { PeopleActionResult, PeopleChange, PeopleRosterModel } from "./people-model.ts";
import styles from "./people-roster.module.css";

interface Props {
  cancelInvite: (id: string) => Promise<PeopleActionResult>;
  changePerson: (id: string, change: PeopleChange) => Promise<PeopleActionResult>;
  inviteAction: ReactNode;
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
    ? `${name} can’t sign in, their sources stop syncing, and their apps, tokens and collectors lose access now. Nothing is deleted. You can let them back in any time.`
    : "Their data sources stop syncing, and their apps and anything else they connected lose access now. Their data here is deleted in 7 days. Until then you can bring them back.";
}

const nameParts = /\s+/;

function initials(name: string) {
  return name
    .split(nameParts)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
}

function expiryLabel(expiresAt: number, now: number) {
  const days = Math.max(0, Math.ceil((expiresAt - now) / 86_400));
  if (days === 0) {
    return "Invited · expires today";
  }
  return `Invited · expires in ${days} ${days === 1 ? "day" : "days"}`;
}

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

function PersonActions({
  person,
  pending,
  onChange,
}: {
  person: PeopleRosterModel["people"][number];
  pending: boolean;
  onChange: (change: PeopleChange) => void;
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
          { label: "Pause", onChoose: () => onChange("pause") },
          { label: "Remove", onChoose: () => onChange("remove") },
        ]}
        label={label}
        pending={pending}
      />
    );
  }
  const restore = person.canRestore ? (
    <Button disabled={pending} onClick={() => onChange("restore")} tone="outlined">
      {person.state === "paused" ? "Let back in" : "Bring back"}
    </Button>
  ) : null;
  if (person.state === "being removed") {
    return restore;
  }
  return (
    <>
      {restore}
      <ActionMenu choices={[{ label: "Remove", onChoose: () => onChange("remove") }]} label={label} pending={pending} />
    </>
  );
}


export function PeopleRoster({ roster, inviteAction, changePerson, cancelInvite }: Props) {
  const router = useRouter();
  const { language, zone } = usePersonDate();
  // An instant from the server, in the page's language and zone: "Dec 8", with the year when it is not this one.
  const shortDate = (at: string) => personDate(at, zone, language, roster.now * 1000);
  const [confirmation, setConfirmation] = useState<Confirmation>();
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
      result = { ok: false, message: "That change couldn’t be saved. Try again." };
    }
    setPending(false);
    if (result.ok) {
      setConfirmation(undefined);
      router.refresh();
    } else {
      setFailure(result.message);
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
          <span>Name / sign-in name</span>
          <span>How they sign in</span>
          <span>Space used</span>
          <span />
        </div>
        <ul className={styles.people}>
          {roster.people.map((person) => (
            <li className={styles.person} key={person.id}>
              <div className={styles.identity}>
                <span aria-hidden="true" className={styles.avatar}>
                  {initials(person.name)}
                </span>
                <div className={styles.nameBlock}>
                  <p className={styles.name}>
                    {person.name}
                    {person.role === "admin" ? <span className={styles.badge}>Admin</span> : null}
                    {person.state === "paused" ? <span className={styles.badge}>Paused</span> : null}
                    {person.state === "being removed" ? <span className={styles.badge}>Being removed</span> : null}
                  </p>
                  <p className={styles.signInName}>{[...new Set([person.signInContact, person.signInName].filter(Boolean))].join(" · ") || "—"}</p>
                  {person.joinedThroughService && person.signInService ? (
                    <p className={styles.signInName}>{joinedThrough(person.signInService, shortDate(person.joinedThroughService))}</p>
                  ) : null}
                  {person.noLongerIn ? (
                    <p className={styles.signInName}>{noLongerIn(person.noLongerIn.groups, shortDate(person.noLongerIn.since))}</p>
                  ) : null}
                </div>
              </div>
              <div className={styles.signInDetails}>
                <p className={styles.method}>{person.signInMethod}</p>
                {/* No figure until every one of the person's data sources has been measured: a blank, never a partial number or a "measuring" word. The empty cell keeps the grid. */}
                <p className={styles.space}>{person.storageBytes === null ? null : formatStorageBytes(person.storageBytes)}</p>
              </div>
              <div className={styles.actions}>
                <PersonActions onChange={(change) => choose(person, change)} pending={pending} person={person} />
              </div>
            </li>
          ))}
        </ul>
      </section>
      {alone ? (
        <div className="rr-g-stack">
          <p>Just you so far.</p>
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
          if (!(open || pending)) {
            setConfirmation(undefined);
          }
        }}
        open={confirm !== undefined}
      >
        <DialogPortal>
          <DialogBackdrop />
          <DialogPopup>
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
