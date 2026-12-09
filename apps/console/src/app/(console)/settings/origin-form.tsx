"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The one form for a way that asks the person for the HTTPS address they already run. It has one
// field, one sentence and one button. What the host's consent data says about the step is still
// sent with the approval, but none of that data is printed here: the words are ours.
import { REMOTE_ACCESS_SIGN_IN_NOTICE } from "./remote-access-words.ts";
import { Input } from "@pdpp/operator-ui/ui/input";
import { useRef, useState } from "react";
import { Button } from "../components/button.tsx";
import { Field } from "../components/field.tsx";
import type { Action, Draft, Prepared } from "./prepare-remote-access.ts";

/** True for a setup step whose declared input is an HTTPS address. Decided by the input's declared kind, never by a way's name. */
export function isOriginInput(done: Extract<Prepared, { kind: "allow" }>): boolean {
  return done.draft.configuration.inputRequirements.some((item) => item.actionId === done.action.id && item.kind === "https-origin" && !item.secret);
}

export function OriginForm({ action, draft, busy, onAllow, onRetry }: {
  action: Action;
  draft: Draft;
  busy: boolean;
  /** May return a promise; the form ignores a second click until it settles. */
  onAllow: (action: Action, input: { value?: string }) => void;
  /** Reads the step's details again. Shown only when they did not load. */
  onRetry: () => void;
}) {
  const [value, setValue] = useState("");
  // A second click can arrive before `busy` renders; the ref closes that gap.
  const submitting = useRef(false);
  const field = draft.configuration.inputRequirements.find((item) => item.actionId === action.id);
  const complete = action.consent?.facts !== undefined && action.consent.disclosures != null;
  async function submit() {
    if (submitting.current || value.trim() === "") return;
    submitting.current = true;
    try {
      await onAllow(action, { value: value.trim() });
    } finally {
      submitting.current = false;
    }
  }
  return (
    <section aria-label="Your own address" className="grid gap-3">
      <Field id="own-address-field" label="Your HTTPS address">
        <Input
          autoComplete="off"
          id="own-address-field"
          name={field?.id}
          onChange={(event) => setValue(event.target.value)}
          placeholder="https://"
          type="text"
          value={value}
        />
      </Field>
      <p className="rr-g-text-body text-muted-foreground">
        DataConnect checks that this address reaches this computer. It changes nothing on your side.
      </p>
      <ul className="rr-g-stack" aria-label="What is true before any check" data-prose>
        <li className="rr-g-text-body">{REMOTE_ACCESS_SIGN_IN_NOTICE}</li>
        <li className="rr-g-text-body">DataConnect charges nothing for this. Your own domain and hosting cost whatever you pay for them.</li>
      </ul>
      {complete ? null : (
        <p className="rr-g-text-body" role="status">
          We couldn't load this step's details. Try again.
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        <Button tone="filled" disabled={busy || !complete || value.trim() === ""} onClick={() => void submit()} type="button">
          Check and turn on
        </Button>
        {complete ? null : (
          <Button tone="outlined" disabled={busy} onClick={onRetry} type="button">
            Try again
          </Button>
        )}
      </div>
    </section>
  );
}
