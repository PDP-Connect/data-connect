"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Caption } from "@pdpp/brand-react";
import { PendingButton } from "../components/pending-button.tsx";
import { useState } from "react";
import { Button } from "../components/button.tsx";
import type { EndingDisposition } from "../lib/ref-client.ts";
import { EndingChoice } from "./ending-choice.tsx";

type RemoveAction = (formData: FormData) => void | { message: string } | Promise<void | { message: string }>;

/**
 * The confirmation step for removing access. Only the submit button sits
 * inside the form; Cancel is a plain button outside it, so it can only close
 * the step and never posts.
 */
export function RemoveAccessConfirmation({
  action,
  app,
  retention,
  fields,
  id,
  onCancel,
  sentence,
  submitLabel,
}: {
  action: RemoveAction;
  app: string;
  retention: readonly string[];
  fields: readonly (readonly [name: string, value: string])[];
  id: string;
  onCancel: () => void;
  sentence: string;
  submitLabel: string;
}) {
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<EndingDisposition | null>(null);
  async function remove(formData: FormData) {
    setError(null);
    const result = await action(formData);
    if (result) setError(result.message);
  }
  return (
    <div aria-labelledby={id} aria-modal="true" className="col-span-full rounded-control border border-border-strong p-3" role="alertdialog">
      <p className="rr-g-text-body font-semibold text-foreground" id={id}>
        {sentence}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <form action={remove}>
          {fields.map(([name, value]) => (
            <input key={`${name}:${value}`} name={name} type="hidden" value={value} />
          ))}
          <input name="confirm_revoke" type="hidden" value="yes" />
          <EndingChoice app={app} id={id} retention={retention} onChange={setChoice} value={choice} />
          {error ? <p role="alert">{error}</p> : null}
          <PendingButton data-ending-submit="" disabled={choice === null} tone="danger" type="submit" pendingLabel="Working…">
            {submitLabel}
          </PendingButton>
        </form>
        <Button tone="outlined" onClick={onCancel} type="button">
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** "Remove this access" on one access page: a button that opens the confirmation step. */
export function RemoveThisAccess({
  action,
  app,
  retention,
  grantId,
  returnTo,
  sentence,
}: {
  action: RemoveAction;
  app: string;
  retention: readonly string[];
  grantId: string;
  returnTo: string;
  sentence: string;
}) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) {
    return (
      <Button tone="danger" onClick={() => setConfirming(true)} type="button">
        Remove this access
      </Button>
    );
  }
  return (
    <RemoveAccessConfirmation
      action={action}
      app={app}
      retention={retention}
      fields={[
        ["grant_id", grantId],
        ["return_to", returnTo],
      ]}
      id={`remove-access-${grantId}`}
      onCancel={() => setConfirming(false)}
      sentence={sentence}
      submitLabel="Remove this access"
    />
  );
}

/** Package removal uses the same explicit confirmation and Cancel as app-row removal. */
export function RemovePackageAccess({
  action,
  app,
  retention,
  packageId,
  sentence,
}: {
  action: RemoveAction;
  app: string;
  retention: readonly string[];
  packageId: string;
  sentence: string;
}) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) {
    return (
      <Button tone="danger" onClick={() => setConfirming(true)} type="button">
        Remove access
      </Button>
    );
  }
  return (
    <RemoveAccessConfirmation
      action={action}
      app={app}
      retention={retention}
      fields={[["package_id", packageId]]}
      id={`remove-package-${packageId}`}
      onCancel={() => setConfirming(false)}
      sentence={sentence}
      submitLabel="Remove access"
    />
  );
}

export function TechnicalRemovePackage({ action, app, retention, packageId, childCount }: { action: RemoveAction; app: string; retention: readonly string[]; packageId: string; childCount: number }) {
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<EndingDisposition | null>(null);
  async function remove(formData: FormData) {
    setError(null);
    const result = await action(formData);
    if (result) setError(result.message);
  }
  return <form action={remove} className="flex flex-wrap items-center gap-3">
    <input name="package_id" type="hidden" value={packageId} />
    <Caption as="label" className="flex items-center gap-2 text-muted-foreground">
      <input name="confirm_revoke" type="checkbox" value="yes" />
      <span>Confirm revoke of package <code className="font-mono">{packageId}</code> and all {childCount} child grants.</span>
    </Caption>
    <EndingChoice app={app} id={`technical-remove-${packageId}`} retention={retention} onChange={setChoice} value={choice} />
    {error ? <p role="alert">{error}</p> : null}
    <PendingButton data-ending-submit="" disabled={choice === null} tone="danger" type="submit" pendingLabel="Working…">Revoke package</PendingButton>
  </form>;
}
