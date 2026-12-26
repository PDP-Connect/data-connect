"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The one step the relay library asks the owner for, drawn from its view (remote-access-view.ts). One
// card per kind of step. Nothing here decides what a step may show: the view hands over operational detail
// for a setup approval only, and this card draws what it is given. The card answers only when the owner presses
// a button, and an approval is answered `approve: true` by Allow, or by Turn on for the route's own confirmation, alone.
import { Input } from "@pdpp/operator-ui/ui/input";
import { useRef, useState } from "react";
import { Button, buttonClass } from "../components/button.tsx";
import { Disclosure as Fold } from "../components/disclosure.tsx";
import { Field } from "../components/field.tsx";
import { OpenExternalLink } from "../components/open-external-link.tsx";
import { CopyAddress } from "../connect/copy-address.tsx";
import { CopyButton } from "./diagnostics.tsx";
import {
  ALLOW,
  CANCEL,
  COMMAND_LEAD,
  CONTINUE,
  COPY_DETAILS,
  DONT_ALLOW,
  NOT_DONE_YET,
  OPEN_STEP_DONE,
  SAVE_SECRET,
  PASTE_HINT,
  type StepView,
  TURN_ON,
  VALUE_PLACEHOLDER,
  valueProblem,
} from "./remote-access-view.ts";

export type GivenAnswer = { approve: boolean } | { value: string } | { choice: string } | { secret: string };

export const OPEN_THE_PAGE = "Open the page";

function Disclosure({ rows }: { rows: { label: string; value: string }[] }) {
  if (rows.length === 0) return null;
  return (
    <dl className="rr-g-stack">
      {rows.map((row) => (
        <div className="rr-g-text-body" key={`${row.label}-${row.value}`}>
          <dt className="rr-g-text-small inline">{row.label}: </dt>
          <dd className="inline break-words">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function StepCard({ step, busy, notDoneYet = false, onAnswer }: { step: StepView; busy: boolean; /** The person said it was done, and the same step is asked again. */ notDoneYet?: boolean; onAnswer: (given: GivenAnswer) => void | Promise<void> }) {
  const [input, setInput] = useState("");
  // A second click can arrive before `busy` renders; the ref closes that gap.
  const sending = useRef(false);
  async function send(given: GivenAnswer) {
    if (sending.current) return;
    sending.current = true;
    setInput("");
    try {
      await onAnswer(given);
    } finally {
      sending.current = false;
    }
  }
  const problem = step.kind === "value" ? valueProblem(step.format, input) : null;
  const typed = input.trim() !== "";
  // An "open" step without its page leaves the person nothing to do, so there is nothing to call done.
  const canBeDone = step.byPerson && (step.kind !== "open" || step.link !== null || step.command !== null);
  return (
    <section aria-label="Remote access step" className="rr-g-stack">
      {step.title ? step.confirm ? <h2 className="rr-g-text-body font-medium">{step.title}</h2> : <h3 className="pdpp-label">{step.title}</h3> : null}
      {step.body ? <p className="rr-g-text-body">{step.body}</p> : null}
      {step.command ? (
        <div className="grid gap-1">
          <span className="rr-g-text-small text-muted-foreground">{COMMAND_LEAD}</span>
          <CopyAddress address={step.command} command />
        </div>
      ) : null}
      {step.help ? <p className="rr-g-text-body text-muted-foreground">{step.help}</p> : null}
      {notDoneYet ? (
        <p className="rr-g-text-body" role="status">
          {NOT_DONE_YET}
        </p>
      ) : null}
      {step.blockedNote && !step.help ? (
        <p className="rr-g-text-body" role="alert">
          {step.blockedNote}
        </p>
      ) : null}
      {step.confirm ? (
        <div className="rr-g-buttons">
          <Button disabled={busy} onClick={() => void send({ approve: true })} tone="filled" type="button">
            {TURN_ON}
          </Button>
          <Button disabled={busy} onClick={() => void send({ approve: false })} tone="outlined" type="button">
            {CANCEL}
          </Button>
        </div>
      ) : null}
      {step.kind === "approve" && !step.confirm ? (
        <>
          {step.changes ? (
            <div className="rr-g-stack" data-testid="way-changes">
              {step.changes.map((sentence) => (
                <p className="rr-g-text-body" key={sentence}>
                  {sentence}
                </p>
              ))}
            </div>
          ) : null}
          <Disclosure rows={step.factsFolded ? [] : step.facts} />
          <Disclosure rows={step.reach ? [{ label: "Reachable from", value: step.reach }] : []} />
          {step.target || step.checkedFrom || step.technicalNotes.length > 0 || (step.factsFolded && step.facts.length > 0) ? (
            <Fold label="Connection details">
              {step.technicalNotes.map((note) => (
                <p className="rr-g-text-body" key={note}>
                  {note}
                </p>
              ))}
              <Disclosure
                rows={[
                  ...(step.factsFolded ? step.facts : []),
                  ...(step.target ? [{ label: "Sends to", value: step.target }] : []),
                  ...(step.checkedFrom ? [{ label: "Checked from", value: step.checkedFrom }] : []),
                ]}
              />
            </Fold>
          ) : null}
          {step.byPerson ? null : (
            <div className="rr-g-buttons">
              <Button disabled={busy} onClick={() => void send({ approve: true })} tone="filled" type="button">
                {ALLOW}
              </Button>
              <Button disabled={busy} onClick={() => void send({ approve: false })} tone="outlined" type="button">
                {DONT_ALLOW}
              </Button>
            </div>
          )}
        </>
      ) : null}
      {step.kind === "value" || step.kind === "secret" ? (
        <>
          {step.link ? (
            <p className="rr-g-text-body">
              <OpenExternalLink className="underline underline-offset-4" href={step.link} rel="noreferrer" target="_blank">
                {OPEN_THE_PAGE} ↗
              </OpenExternalLink>
            </p>
          ) : null}
          <Field id="remote-access-step-field" label={step.field ?? step.title ?? ""}>
            <Input
              autoComplete="off"
              id="remote-access-step-field"
              onChange={(event) => setInput(event.target.value)}
              placeholder={step.kind === "secret" ? PASTE_HINT : VALUE_PLACEHOLDER}
              type={step.kind === "secret" ? "password" : "text"}
              value={input}
            />
          </Field>
          {problem ? (
            <p className="rr-g-text-body" role="alert">
              {problem}
            </p>
          ) : null}
          <div className="rr-g-buttons">
            <Button
              disabled={busy || !typed || problem !== null}
              onClick={() => void send(step.kind === "secret" ? { secret: input } : { value: input.trim() })}
              tone="filled"
              type="button"
            >
              {step.kind === "secret" ? SAVE_SECRET : CONTINUE}
            </Button>
          </div>
        </>
      ) : null}
      {step.kind === "choice" ? (
        <>
          <fieldset aria-label={step.field ?? step.title ?? undefined} className="rr-g-stack">
            {step.options.map((option) => (
              <label className="rr-g-text-body" key={option.value}>
                <input checked={input === option.value} name="remote-access-choice" onChange={() => setInput(option.value)} type="radio" value={option.value} />{" "}
                {option.label}
              </label>
            ))}
          </fieldset>
          <div className="rr-g-buttons">
            <Button disabled={busy || input === ""} onClick={() => void send({ choice: input })} tone="filled" type="button">
              {CONTINUE}
            </Button>
          </div>
        </>
      ) : null}
      {step.support ? (
        <div>
          <CopyButton label={COPY_DETAILS} text={step.support} />
        </div>
      ) : null}
      {step.byPerson && !canBeDone ? (
        <p className="rr-g-text-body" role="alert">The page for this step is unavailable. Turn off remote access and try again.</p>
      ) : null}
      {canBeDone ? (
        <div className="rr-g-buttons">
          {step.link ? (
            <OpenExternalLink className={buttonClass({ tone: "filled" })} href={step.link} rel="noreferrer" target="_blank">
              {OPEN_THE_PAGE}
            </OpenExternalLink>
          ) : null}
          <Button disabled={busy} onClick={() => void send({ approve: true })} tone={step.link ? "outlined" : "filled"} type="button">
            {OPEN_STEP_DONE}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
