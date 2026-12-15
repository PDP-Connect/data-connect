// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import Link from "next/link";
import { Input } from "@pdpp/operator-ui/ui/input";
import { previewWords, turnedAwayWords, WHO_CAN_JOIN } from "pdpp-reference-implementation/people-admission-words";
import { Button } from "../../components/button.tsx";
import { Disclosure } from "../../components/disclosure.tsx";
import { Field } from "../../components/field.tsx";
import { Row } from "../../components/row.tsx";
import { personDate } from "../../history/day-cut.ts";
import { usePersonDate } from "../../history/person-date-context.tsx";
import { type Choice, typedGroups, useWhoCanJoin } from "./use-who-can-join.ts";

/** "Who can join" (R26): shown once the service is on. Three choices, one selected. */
export function WhoCanJoin() {
  const join = useWhoCanJoin();
  const { language, zone } = usePersonDate();
  const { admission } = join;
  if (join.problem) {
    return (
      <div className="rr-g-stack">
        <p role="alert">{join.problem}</p>
        <Button onClick={join.retry} tone="outlined">
          Try again
        </Button>
      </div>
    );
  }
  if (!admission) {
    return <p>Loading who can join…</p>;
  }
  const service = admission.label;
  const when = (at: string) => personDate(at, zone, language);
  // What the admin's sign-in showed holds only for the saved claim name; under a new one, groups are not known yet.
  const claimChanged = (join.claim.trim() || "groups") !== admission.groupsClaim;
  const groupsUsable = admission.groupsSent === "sent" && !claimChanged;
  // Until the owner's check under People has passed, nobody joins without an invitation, so only that choice is open.
  const ready = admission.joiningReady;
  const groupsWords = claimChanged
    ? WHO_CAN_JOIN.claimChanged(service)
    : admission.groupsSent === "not_sent"
      ? WHO_CAN_JOIN.groupsUnavailable(service)
      : WHO_CAN_JOIN.groupsUnknown(service);
  const typed = typedGroups(join.groupsText);
  const rule =
    join.choice === "groups" ? ({ kind: "groups", groups: typed } as const) : ({ kind: join.choice } as const);
  const lines = join.preview ? previewWords(rule, join.preview.preview, service) : [];
  const option = (value: Choice, label: string, disabled = false) => (
    <label className={disabled ? "rr-g-check opacity-60" : "rr-g-check"}>
      <input
        checked={join.choice === value}
        disabled={disabled || join.busy}
        name="who-can-join"
        onChange={() => join.choose(value)}
        type="radio"
        value={value}
      />
      {label}
    </label>
  );

  return (
    <section aria-label={WHO_CAN_JOIN.heading} className="rr-g-stack">
      <p>
        <strong>{WHO_CAN_JOIN.heading}</strong>
      </p>
      <form
        className="rr-g-form"
        onSubmit={(event) => {
          event.preventDefault();
          join.save();
        }}
      >
        <fieldset aria-describedby={ready ? undefined : "who-can-join-not-ready"} className="rr-g-stack">
          <legend className="sr-only">{WHO_CAN_JOIN.heading}</legend>
          {option("invite", WHO_CAN_JOIN.inviteOnly)}
          <div className="rr-g-stack">
            {option("groups", WHO_CAN_JOIN.inGroup(service), !ready || (!groupsUsable && join.choice !== "groups"))}
            {groupsUsable || !ready ? null : <p className="rr-g-prose">{groupsWords}</p>}
          </div>
          {join.choice === "groups" ? (
            <Field help={WHO_CAN_JOIN.groupNamesHelp} id="who-can-join-groups" label={WHO_CAN_JOIN.groupNames}>
              <Input
                autoCapitalize="none"
                disabled={join.busy}
                id="who-can-join-groups"
                onChange={(event) => join.changeGroups(event.currentTarget.value)}
                spellCheck={false}
                value={join.groupsText}
              />
            </Field>
          ) : null}
          {join.choice === "groups" && admission.seenGroups.length ? (
            <div className="rr-g-prose">
              <span>{WHO_CAN_JOIN.seenGroups(service)}</span>{" "}
              {admission.seenGroups.map((name) => (
                <Button key={name} onClick={() => join.addSeen(name)} tone="outlined">
                  {name}
                </Button>
              ))}
            </div>
          ) : null}
          {join.choice === "groups"
            ? join.preview?.suggestions.map(({ typed: name, seen }) => (
                <p key={name}>
                  <Button onClick={() => join.takeSuggestion(name, seen)} tone="outlined">
                    {WHO_CAN_JOIN.didYouMean(seen)}
                  </Button>
                </p>
              ))
            : null}
          {option("anyone", WHO_CAN_JOIN.anyone(service), !ready)}
          {join.choice === "anyone" ? <p role="note">{WHO_CAN_JOIN.anyoneWarning(service)}</p> : null}
          {ready ? null : (
            <div className="rr-g-prose">
              <p id="who-can-join-not-ready">
                You can choose these after you invite your first person. <Link className="underline" href="/settings/people">Go to People</Link>
              </p>
            </div>
          )}
        </fieldset>
        {lines.length ? (
          <div aria-live="polite" className="rr-g-prose">
            {lines.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
        ) : null}
        <div className="rr-g-prose">
          <p>
            People who already have a DataConnect here keep it. To end someone’s access, pause or remove them in{" "}
            <Link className="underline" href="/settings/people">People</Link>.
          </p>
        </div>
        <Disclosure label={WHO_CAN_JOIN.claimName}>
          <Field help={WHO_CAN_JOIN.claimNameHelp(service)} id="who-can-join-claim" label={WHO_CAN_JOIN.claimName}>
            <Input
              autoCapitalize="none"
              disabled={join.busy}
              id="who-can-join-claim"
              maxLength={200}
              onChange={(event) => join.changeClaim(event.currentTarget.value)}
              spellCheck={false}
              value={join.claim}
            />
          </Field>
        </Disclosure>
        <div className="rr-g-form__submit">
          {/* Outlined: the settings form's own Save is the page's one main action (GRAMMAR.md 5). */}
          <Button disabled={join.busy || (join.choice === "groups" && typed.length === 0)} tone="outlined" type="submit">
            {join.confirmingAnyone ? WHO_CAN_JOIN.anyoneConfirm(service) : WHO_CAN_JOIN.save}
          </Button>
        </div>
        {join.feedback ? <p role="alert">{join.feedback}</p> : null}
        {!join.feedback && join.saved ? <p role="status">{WHO_CAN_JOIN.saved}</p> : null}
      </form>

      <section aria-label={WHO_CAN_JOIN.turnedAwayHeading} className="rr-g-stack">
        <p>
          <strong>{WHO_CAN_JOIN.turnedAwayHeading}</strong>
        </p>
        {admission.turnedAway.length ? (
          <div>
            {admission.turnedAway.map((row) => (
              <Row
                key={`${row.at}-${row.name ?? ""}`}
                name={row.name ?? WHO_CAN_JOIN.someone}
                second={`${when(row.at)} · ${turnedAwayWords(row.reason, row.groups, service)}`}
              />
            ))}
          </div>
        ) : (
          <p className="rr-g-prose">{WHO_CAN_JOIN.turnedAwayEmpty}</p>
        )}
      </section>

      {admission.notLetBack.length ? (
        <section aria-label={WHO_CAN_JOIN.notLetBackHeading} className="rr-g-stack">
          <p>
            <strong>{WHO_CAN_JOIN.notLetBackHeading}</strong>
          </p>
          <div>
            {admission.notLetBack.map((person) => (
              <Row
                action={
                  <Button disabled={join.busy} onClick={() => join.allowAgain(person.id)} tone="outlined">
                    {WHO_CAN_JOIN.allowAgain}
                  </Button>
                }
                key={person.id}
                name={person.name}
                second={when(person.removedAt)}
              />
            ))}
          </div>
        </section>
      ) : null}
    </section>
  );
}
