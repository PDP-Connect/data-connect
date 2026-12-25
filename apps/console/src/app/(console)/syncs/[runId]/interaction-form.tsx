"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcInput } from "@pdpp/brand-react";
import { useRouter } from "next/navigation";
import { type SyntheticEvent, useState, useTransition } from "react";
import { type RunInteractionActionState, submitRunInteractionAction } from "./actions.ts";
import { Field } from "../../components/field.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { Button } from "../../components/button.tsx";
import { useNeedActionTone } from "../../components/needs-you.tsx";

interface InteractionField {
  autocomplete?: string | null;
  format: "email" | "password" | "text";
  label: string | null;
  name: string;
  required: boolean;
}

interface Props {
  fields: InteractionField[];
  interactionId: string;
  kind: "credentials" | "otp" | "manual_action" | string;
  message: string;
  runId: string;
  submitLabel?: string | null;
  previewError?: string;
  preview?: boolean;
  serviceName?: string;
  returnHref?: string;
  heading?: boolean;
  inNeedsRow?: boolean;
}

const INITIAL: RunInteractionActionState = { error: null, status: null };

export function RunInteractionForm({ runId, interactionId, kind, message, fields, submitLabel, previewError, preview, serviceName, returnHref, heading = true, inNeedsRow = false }: Props) {
  const router = useRouter();
  const needActionTone = useNeedActionTone();
  const submitTone = inNeedsRow ? needActionTone : "filled";
  const [isPending, startTransition] = useTransition();
  const [state, setState] = useState<RunInteractionActionState>({ ...INITIAL, error: previewError ?? null });
  const [confirmingCancel, setConfirmingCancel] = useState(false);

  function submitWithStatus(formData: FormData, status: "success" | "cancelled") {
    if (preview) return;
    formData.set("status", status);
    formData.set("run_id", runId);
    formData.set("interaction_id", interactionId);
    startTransition(async () => {
      const next = await submitRunInteractionAction(INITIAL, formData);
      setState(next);
      if (!next.error) {
        if (returnHref) router.replace(returnHref);
        else router.refresh();
      }
    });
  }

  function handleSubmit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    submitWithStatus(formData, "success");
  }

  function handleCancel() {
    setConfirmingCancel(true);
  }

  function confirmCancel() {
    submitWithStatus(new FormData(), "cancelled");
    setConfirmingCancel(false);
  }

  const effectiveFields =
    kind === "otp" && fields.length === 0
      ? [
          {
            format: "text" as const,
            label: "Code",
            name: "code",
            required: true,
          },
        ]
      : fields;
  const showFields = kind !== "manual_action" && effectiveFields.length > 0;
  const effectiveSubmitLabel = kind === "credentials" ? "Continue" : submitLabel ?? getSubmitLabel(kind);

  return (
    <form
      aria-label="Answer this request"
      id={kind === "credentials" ? "sign-in-details" : undefined}
      autoComplete="off"
      className="rr-g-form"
      onSubmit={handleSubmit}
    >
      {kind === "credentials" && serviceName && heading ? <h2 className="rr-g-group__label">{serviceName} needs your sign-in details</h2> : null}
      {message ? <p className="rr-g-second">{message}</p> : null}
      {showFields ? (
        <>
          {effectiveFields.map((field) => {
            const fieldId = `interaction-${interactionId}-${field.name}`;
            return (
              <Field id={fieldId} key={field.name} label={<>{field.label || field.name}{field.required ? <span aria-hidden="true"> *</span> : null}</>}>
                <IcInput
                  autoComplete={field.autocomplete ?? "off"}
                  id={fieldId}
                  name={field.name}
                  required={field.required}
                  spellCheck={false}
                  type={field.format}
                />
              </Field>
            );
          })}
        </>
      ) : null}
      <p className="rr-g-second">
        {kind === "credentials" ? `DataConnect passes these to ${serviceName ?? "the service"} for this sign-in only. It does not keep them.` : "Your answer is used only for this sync. DataConnect does not save it with the data source."}
      </p>
      {state.error ? (
        <p role="alert">
          <StateMark tone="attention">{state.error}</StateMark>
        </p>
      ) : null}
      {kind === "otp" ? <p className="rr-g-second" id={`cancel-code-${interactionId}`}>Cancel skips this code request. The sync may continue without it.</p> : null}
      {confirmingCancel ? (
        <fieldset className="rr-g-stack">
          <legend>Cancel this request? DataConnect stops waiting for your answer.</legend>
          <div className="rr-g-buttons">
            <Button tone="danger" disabled={isPending} onClick={confirmCancel} type="button">
              Yes, cancel interaction
            </Button>
            <Button tone="outlined" disabled={isPending} onClick={() => setConfirmingCancel(false)} type="button">
              Keep answering
            </Button>
          </div>
        </fieldset>
      ) : (
        <div className="rr-g-form__submit">
          <Button tone={submitTone} disabled={isPending} type="submit">
            {isPending ? "Submitting…" : effectiveSubmitLabel}
          </Button>
          {kind !== "credentials" ? <Button aria-describedby={kind === "otp" ? `cancel-code-${interactionId}` : undefined} tone="outlined" disabled={isPending} onClick={handleCancel} type="button">
            Cancel
          </Button> : null}
        </div>
      )}
    </form>
  );
}

function getSubmitLabel(kind: Props["kind"]): string {
  if (kind === "manual_action") {
    return "Done";
  }
  if (kind === "otp") {
    return "Submit code";
  }
  return "Submit credentials";
}
