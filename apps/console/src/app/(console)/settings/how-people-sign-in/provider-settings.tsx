// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { type FormEvent, useState } from "react";
import { Button } from "../../components/button.tsx";
import { CopyField } from "../../components/copy-field.tsx";
import { Field } from "../../components/field.tsx";
import { SettingsDisclosure } from "../../components/page-kinds.tsx";
import { type ProviderProblemMessage, useProviderSettings } from "./use-provider-settings.ts";

function ProviderProblem({ value }: { value: string | ProviderProblemMessage }) {
  if (typeof value === "string" || !value.configuredOrigin) {
    return <p role="alert">{typeof value === "string" ? value : value.message}</p>;
  }
  const href = new URL("/settings/how-people-sign-in", value.configuredOrigin).href;
  return (
    <p role="alert">
      Open DataConnect at{" "}
      <a className="underline" href={href}>
        {value.configuredOrigin}
      </a>{" "}
      to manage the sign-in service.
    </p>
  );
}

export function ProviderSettings({ hasPassword, testResult }: { hasPassword: boolean; testResult?: string }) {
  const settings = useProviderSettings(testResult);
  const { load } = settings;
  // Whether the fold is open now, as the person last left it (the toggle reports it): kept here so it survives
  // the test screen and edits that are undone. A new result or edit opens it, even if it was closed meanwhile.
  const [foldOpen, setFoldOpen] = useState(false);
  // A new result, or the first edit, opens the fold. Adjusted while rendering, not in an effect, so there is no extra pass.
  const waitingForSave = settings.tested || settings.edited;
  const [seen, setSeen] = useState<{ feedback: typeof settings.feedback; waitingForSave: boolean }>({
    feedback: null,
    waitingForSave: false,
  });
  if (seen.feedback !== settings.feedback || seen.waitingForSave !== waitingForSave) {
    setSeen({ feedback: settings.feedback, waitingForSave });
    if ((settings.feedback && settings.feedback !== seen.feedback) || (waitingForSave && !seen.waitingForSave)) {
      setFoldOpen(true);
    }
  }
  if (!load) {
    return <p role="status">Loading sign-in settings…</p>;
  }
  if ("problem" in load) {
    return (
      <div className="rr-g-stack">
        <ProviderProblem value={load.problem} />
        <Button onClick={settings.retry} tone="outlined">
          {load.unconfirmed ? "Check" : "Try again"}
        </Button>
      </div>
    );
  }

  const { active, callback, csrfToken, draft, providerOnlyPeople } = load.config;
  const { providerProofLabel } = settings;
  const canTest = Boolean(hasPassword || providerProofLabel);
  const registrationBlocked = settings.changingRegistration && Boolean(providerOnlyPeople?.length);
  const { fields, feedback } = settings;

  function onTest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    settings.prepareTest(String(form.get("clientSecret") ?? ""));
  }

  const providerLabel = fields.label.trim() || "your sign-in service";
  // Confirming a test is a screen of its own: it replaces the settings while it is open.
  return settings.proof && draft ? (
    <TestSignIn
      cancel={settings.cancelProof}
      csrfToken={csrfToken}
      hasPassword={hasPassword}
      providerProofLabel={providerProofLabel}
      revision={draft.revision}
    />
  ) : (
    <div className="rr-g-stack">
      {active ? (
        <section aria-label="Who gets in" className="rr-g-prose">
          <p>{active.label} is on.</p>
          <p>Only people you invite can join. Passwords remain available.</p>
        </section>
      ) : null}

      {/* Closed on a plain visit; opened when a result or the next step (Save) arrives inside it. */}
      <SettingsDisclosure
        label={active ? `Change ${active.label} settings` : undefined}
        onToggle={setFoldOpen}
        open={foldOpen}
      >
        <Field label={`Return address · copy this into ${providerLabel}`}>
          <CopyField label="Return address" value={callback} />
        </Field>

        <form className="rr-g-form" method="post" onSubmit={onTest}>
          {active ? <h2>Change the provider address</h2> : null}
          <Field id="provider-issuer" label="Provider address">
            <input
              autoCapitalize="none"
              disabled={settings.busy}
              id="provider-issuer"
              onChange={(event) => settings.changeField("issuer", event.currentTarget.value)}
              required
              spellCheck={false}
              type="url"
              value={fields.issuer}
            />
            <p className="rr-g-prose">Authentik: use the address for this app. Authelia: use its sign-in address.</p>
            <p className="rr-g-prose">Pocket ID: use its server address. Keycloak: use the address for your realm.</p>
          </Field>
          <Field id="provider-client-id" label="App ID">
            <input
              autoCapitalize="none"
              disabled={settings.busy}
              id="provider-client-id"
              maxLength={512}
              onChange={(event) => settings.changeField("clientId", event.currentTarget.value)}
              required
              spellCheck={false}
              value={fields.clientId}
            />
          </Field>
          <Field
            help={
              settings.existingSecret
                ? "An app secret is saved. Re-enter it when changing the settings."
                : "No app secret? Leave this empty."
            }
            id="provider-client-secret"
            label="App secret"
          >
            <input
              autoComplete="new-password"
              disabled={settings.busy || settings.clearSecret}
              id="provider-client-secret"
              key={draft?.revision ?? active?.revision ?? ""}
              maxLength={4096}
              name="clientSecret"
              onChange={(event) => settings.changeSecret(event.currentTarget.value !== "")}
              type="password"
            />
          </Field>
          {settings.existingSecret ? (
            <label className="rr-g-check">
              <input
                checked={settings.clearSecret}
                disabled={settings.busy}
                onChange={(event) => settings.changeClearSecret(event.currentTarget.checked)}
                type="checkbox"
              />
              Use an app without a secret
            </label>
          ) : null}
          <Field id="provider-label" label="Name on the button">
            <input
              disabled={settings.busy}
              id="provider-label"
              maxLength={100}
              onChange={(event) => settings.changeField("label", event.currentTarget.value)}
              required
              value={fields.label}
            />
          </Field>
          {active && settings.changingRegistration ? (
            <RegistrationWarning activeLabel={active.label} people={providerOnlyPeople} />
          ) : null}
          <ProviderFormActions
            busy={settings.busy}
            canSave={settings.tested && !registrationBlocked}
            canTest={canTest}
            save={settings.enable}
            saveLabel={active ? "Save" : `Turn on ${providerLabel}`}
          />
          {feedback ? <ProviderProblem value={feedback} /> : null}
          {!feedback && settings.tested ? <p role="status">Test sign-in passed.</p> : null}
        </form>
      </SettingsDisclosure>
    </div>
  );
}

const noConfirmation = "Set a password before testing these sign-in settings.";

function ProviderFormActions({
  busy,
  canSave,
  canTest,
  save,
  saveLabel,
}: {
  busy: boolean;
  canSave: boolean;
  canTest: boolean;
  save: () => Promise<void>;
  saveLabel: string;
}) {
  return (
    <>
      {canTest ? null : <p>{noConfirmation}</p>}
      <div className="rr-g-form__submit">
        <Button disabled={busy || !canTest} tone="outlined" type="submit">
          Test sign-in
        </Button>
        <Button disabled={busy || !canSave} onClick={save}>
          {saveLabel}
        </Button>
      </div>
    </>
  );
}

function RegistrationWarning({ activeLabel, people }: { activeLabel: string; people?: string[] }) {
  const dependentNames = [...new Set(people)];
  return (
    <div className="rr-g-stack">
      {dependentNames.length ? (
        <>
          <ul>
            {dependentNames.map((name) => (
              <li key={name}>
                {name} signs in only with {activeLabel}.
              </li>
            ))}
          </ul>
          <p>Before you change these settings, each of these people needs to add a password or be removed.</p>
        </>
      ) : (
        <p>Changing the provider address or App ID can affect how people sign in.</p>
      )}
      <p>Test sign-in with the new settings before saving.</p>
    </div>
  );
}

function TestSignIn({
  cancel,
  csrfToken,
  hasPassword,
  providerProofLabel,
  revision,
}: {
  cancel: () => void;
  csrfToken: string;
  hasPassword: boolean;
  providerProofLabel?: string;
  revision: string;
}) {
  const [proofMethod, setProofMethod] = useState(hasPassword ? "password" : "provider");
  if (!(hasPassword || providerProofLabel)) {
    return (
      <div className="rr-g-stack">
        <p role="alert">{noConfirmation}</p>
        <Button onClick={cancel} tone="outlined">
          Back
        </Button>
      </div>
    );
  }
  return (
    <form action="/owner/provider/test" aria-label="Confirm your sign-in" className="rr-g-form" method="post">
      <h2>Confirm your sign-in</h2>
      <p>Use a way you already sign in to continue the test.</p>
      <input name="revision" type="hidden" value={revision} />
      <input name="_csrf" type="hidden" value={csrfToken} />
      {providerProofLabel && hasPassword ? (
        <Field id="provider-proof-method" label="Confirm with">
          <select
            id="provider-proof-method"
            onChange={(event) => setProofMethod(event.currentTarget.value)}
            value={proofMethod}
          >
            <option value="password">Password</option>
            <option value="provider">{providerProofLabel}</option>
          </select>
        </Field>
      ) : null}
      {proofMethod === "password" ? (
        <Field id="provider-current-password" label="Current password">
          <input
            autoComplete="current-password"
            id="provider-current-password"
            name="currentPassword"
            required
            type="password"
          />
        </Field>
      ) : (
        <input name="proofMethod" type="hidden" value="provider" />
      )}
      <div className="rr-g-form__submit">
        <Button type="submit">Continue</Button>
        <Button onClick={cancel} tone="outlined">
          Cancel
        </Button>
      </div>
    </form>
  );
}
