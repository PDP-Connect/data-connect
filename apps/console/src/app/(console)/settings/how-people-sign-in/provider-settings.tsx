// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { type FormEvent, useId, useLayoutEffect, useRef, useState } from "react";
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
  const { fold, load } = settings;
  const disclosure = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    // The browser changes open before delivering toggle. Reconcile even when React last rendered the same value.
    const element = disclosure.current;
    if (element && element.open !== fold.open) element.open = fold.open;
  }, [fold]);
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
  const saveReason = saveBlockedReason({ canTest, fields, registrationBlocked, tested: settings.tested });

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
        onToggle={settings.toggleFold}
        open={fold.open}
        ref={disclosure}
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
            saveReason={saveReason}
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

const REQUIRED_BOXES = [
  { field: "issuer", name: "Provider address" },
  { field: "clientId", name: "App ID" },
  { field: "label", name: "Name on the button" },
] as const;

/**
 * What the greyed save button waits for, as one line; null when nothing the person can do is missing
 * (the button is live, or the line above already says why testing is not possible).
 */
function saveBlockedReason({
  canTest,
  fields,
  registrationBlocked,
  tested,
}: {
  canTest: boolean;
  fields: Record<"issuer" | "clientId" | "label", string>;
  registrationBlocked: boolean;
  tested: boolean;
}): string | null {
  const empty = REQUIRED_BOXES.filter(({ field }) => fields[field].trim() === "");
  if (empty.length === REQUIRED_BOXES.length) return "Fill in the three boxes above first.";
  if (empty.length) return `Fill in ${empty.map(({ name }) => name).join(" and ")} first.`;
  if (!tested) return canTest ? "Run Test sign-in first." : null;
  return registrationBlocked ? "Give these people a password, or remove them, first." : null;
}

function ProviderFormActions({
  busy,
  canSave,
  canTest,
  save,
  saveLabel,
  saveReason,
}: {
  busy: boolean;
  canSave: boolean;
  canTest: boolean;
  save: () => Promise<void>;
  saveLabel: string;
  saveReason: string | null;
}) {
  const reasonId = useId();
  const showReason = !canSave && saveReason !== null;
  return (
    <>
      {canTest ? null : <p>{noConfirmation}</p>}
      <div className="rr-g-form__submit">
        <Button disabled={busy || !canTest} tone="outlined" type="submit">
          Test sign-in
        </Button>
        <Button aria-describedby={showReason ? reasonId : undefined} disabled={busy || !canSave} onClick={save}>
          {saveLabel}
        </Button>
      </div>
      {showReason ? (
        <p className="rr-g-second" id={reasonId}>
          {saveReason}
        </p>
      ) : null}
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
