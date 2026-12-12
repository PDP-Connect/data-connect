"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buttonClass } from "../../components/button.tsx";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { PendingSubmit } from "@pdpp/brand-react/pending-submit";
import type { CredentialFieldSpec } from "./credential-fields.tsx";
import { fillInFirst, firstEmptyRequiredField } from "./credential-help.ts";

/**
 * The one submit button of a connect form. It disables itself and says it is busy once pressed,
 * for a server action (form status) and for a plain POST (the press itself), so a second press
 * cannot start a second sign-in.
 */
export function SubmitButton({ children, gate }: { children: ReactNode; gate?: SubmitGate }) {
  return gate ? <GatedSubmit gate={gate}>{children}</GatedSubmit> : <Submit reasonId={undefined}>{children}</Submit>;
}

/** The fields a form needs before it can be sent: the same ones the browser would refuse an empty submit for. */
export interface SubmitGate {
  /** False when a blank submission is valid; once any field has a value the form needs its required fields. */
  enforced: boolean;
  fields: readonly CredentialFieldSpec[];
  /** The name of a checkbox in the same form that turns the fields on: while it is unchecked they are not sent, so they count as empty. */
  whenChecked?: string;
}

// What the page first draws: only a non-secret field's saved default is a value.
const startingValue = (fields: readonly CredentialFieldSpec[]) => (name: string) => {
  const field = fields.find((candidate) => candidate.name === name);
  return field && !field.secret ? (field.defaultValue ?? "") : "";
};

const checked = (form: HTMLFormElement, name: string) => {
  const control = form.elements.namedItem(name);
  return control instanceof HTMLInputElement && control.checked;
};

/** Greyed with one line saying which field it waits for; the form, its fields and what it sends are unchanged. */
function GatedSubmit({ children, gate }: { children: ReactNode; gate: SubmitGate }) {
  const wrapper = useRef<HTMLDivElement>(null);
  const reasonId = useId();
  const [waitingFor, setWaitingFor] = useState(() =>
    gate.whenChecked ? null : firstEmptyRequiredField(gate.fields, startingValue(gate.fields), gate.enforced),
  );
  useEffect(() => {
    const form = wrapper.current?.closest("form");
    if (!form) return;
    const read = () => {
      const switchedOn = gate.whenChecked === undefined || checked(form, gate.whenChecked);
      // A box switched on but not drawn yet (this runs before React draws it) holds only its saved value.
      const saved = startingValue(gate.fields);
      const valueOf = (name: string) => {
        if (!switchedOn) return "";
        const control = form.elements.namedItem(name);
        return control instanceof HTMLInputElement ? control.value : saved(name);
      };
      setWaitingFor(firstEmptyRequiredField(gate.fields, valueOf, gate.enforced));
    };
    read();
    form.addEventListener("input", read);
    form.addEventListener("change", read);
    return () => {
      form.removeEventListener("input", read);
      form.removeEventListener("change", read);
    };
  }, [gate.enforced, gate.fields, gate.whenChecked]);
  return (
    <div className="rr-g-stack" ref={wrapper}>
      <Submit reasonId={waitingFor ? reasonId : undefined}>{children}</Submit>
      {waitingFor ? <p className="rr-g-second" id={reasonId}>{fillInFirst(waitingFor)}</p> : null}
    </div>
  );
}

function Submit({ children, reasonId }: { children: ReactNode; reasonId: string | undefined }) {
  return (
    <PendingSubmit
      aria-describedby={reasonId}
      className={buttonClass({ size: "large", tone: "filled" })}
      disabled={reasonId !== undefined}
    >
      {children}
    </PendingSubmit>
  );
}
