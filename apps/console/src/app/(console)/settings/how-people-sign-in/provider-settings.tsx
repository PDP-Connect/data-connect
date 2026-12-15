// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import Link from "next/link";
import { continueWithService } from "pdpp-reference-implementation/sign-in-service-words";
import { type FormEvent, type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import { BoundedLoading } from "../../components/bounded-loading.tsx";
import { Button } from "../../components/button.tsx";
import { CopyField } from "../../components/copy-field.tsx";
import { Field } from "../../components/field.tsx";
import { Row } from "../../components/row.tsx";
import { addressReach } from "../../connect/remote-access.ts";
import { SettingsDisclosure } from "../../components/page-kinds.tsx";
import { WhoCanJoin } from "./who-can-join.tsx";
import { dependentRefusals, type ProviderProblemMessage, useProviderSettings } from "./use-provider-settings.ts";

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

export function ProviderSettings({
  hasPassword,
  testResult,
  deadlineMs,
}: {
  hasPassword: boolean;
  testResult?: string;
  deadlineMs?: number;
}) {
  const settings = useProviderSettings(testResult, deadlineMs);
  const { fold, load } = settings;
  const disclosure = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    // The browser changes open before delivering toggle. Reconcile even when React last rendered the same value.
    const element = disclosure.current;
    if (element && element.open !== fold.open) element.open = fold.open;
  }, [fold]);
  if (!load) {
    return <BoundedLoading><p role="status">Loading sign-in settings…</p></BoundedLoading>;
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

  const { csrfToken, draft } = load.config;
  // A pending proof has its own screen; the setup form stays hidden while it is open.
  return settings.proof && draft ? (
    <TestSignIn
      cancel={settings.cancelProof}
      csrfToken={csrfToken}
      hasPassword={hasPassword}
      providerProofLabel={settings.providerProofLabel}
      revision={draft.revision}
    />
  ) : (
    <SetupScreen config={load.config} disclosure={disclosure} hasPassword={hasPassword} settings={settings} />
  );
}

type Settings = ReturnType<typeof useProviderSettings>;
type LoadedConfig = Extract<NonNullable<Settings["load"]>, { config: unknown }>["config"];

/** Who can join, turning the service off, and the setup form (folded while the service is on). */
function SetupScreen({
  config,
  disclosure,
  hasPassword,
  settings,
}: {
  config: LoadedConfig;
  disclosure: RefObject<HTMLDetailsElement | null>;
  hasPassword: boolean;
  settings: Settings;
}) {
  const { active, callback, draft, providerOnlyPeople } = config;
  const { providerProofLabel } = settings;
  const canTest = Boolean(hasPassword || providerProofLabel);
  const registrationBlocked = settings.changingRegistration && Boolean(providerOnlyPeople?.length);
  const { fields, feedback } = settings;
  const missing = REQUIRED_BOXES.filter(({ field }) => fields[field].trim() === "");
  const missingReason = missing.length === REQUIRED_BOXES.length
    ? "Fill in the address, the client ID and the name first."
    : missing.length ? `Fill in ${missing.map(({ name }) => name).join(" and ")} first.` : null;
  const saveReason = missingReason ?? saveBlockedReason({ canTest, registrationBlocked, testFailed: settings.testFailed, tested: settings.tested });

  function onTest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canTest || missing.length || settings.busy) return;
    const form = new FormData(event.currentTarget);
    settings.prepareTest(String(form.get("clientSecret") ?? ""));
  }

  const buttonName = fields.label.trim();
  const providerLabel = buttonName || "your sign-in service";
  // A sign-in service elsewhere cannot send anyone back to an address that works only on this computer.
  const reach = addressReach(callback).kind;
  const returnAddress = reach === "this-computer" || reach === "unusable" ? null : callback;
  const setup = (
    <>
      {returnAddress ? (
        <Field label={`Return address · copy this into ${providerLabel}`}>
          <CopyField label="Return address" value={returnAddress} />
        </Field>
      ) : active ? null : (
        <p role="status">
          This server has no address people can reach it at yet, so there is no return address to copy.{" "}
          <Link className="underline" href={REMOTE_ACCESS_PATH}>Set one in Remote access.</Link>
        </p>
      )}

      <form className="rr-g-form" method="post" onSubmit={onTest}>
        <Field id="provider-issuer" label="Sign-in service address">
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
          <p className="rr-g-prose">Use the address your sign-in service gives for apps that sign people in.</p>
        </Field>
        <Field id="provider-client-id" label="Client ID">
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
              ? "A client secret is saved. Re-enter it when changing the settings."
              : "No client secret? Leave this empty."
          }
          id="provider-client-secret"
          label="Client secret"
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
            Use a client without a secret
          </label>
        ) : null}
        <Field id="provider-label" label="Name on the button" help={`People see this on the sign-in page, as “${continueWithService(buttonName || "the name you type")}”.`}>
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
          missingReason={missingReason}
          save={settings.enable}
          saveReason={saveReason}
          saveLabel={active ? "Save" : `Turn on ${providerLabel}`}
        />
        {feedback ? <ProviderProblem value={feedback} /> : null}
        {feedback && dependentRefusals.has(typeof feedback === "string" ? feedback : feedback.message) ? <AddPasswordHint /> : null}
        {!feedback && settings.tested ? <p role="status">Test sign-in passed.</p> : null}
      </form>
    </>
  );
  return (
    <div className="rr-g-stack">
      {active ? (
        <>
          {returnAddress ? (
            <p>{active.label} is on.</p>
          ) : (
            // The service is on, but a sign-in service elsewhere cannot send anyone back to this server: say so here, not beside "on".
            <p role="status">
              {active.label} is on, but this server has no address people can reach it at yet, so no one can sign in with it
              from another device. <Link className="underline" href={REMOTE_ACCESS_PATH}>Set one in Remote access.</Link>
            </p>
          )}
          <WhoCanJoin />
          <section aria-label="Turn off" className="rr-g-prose">
            <TurnOff busy={settings.busy} label={active.label} people={providerOnlyPeople} turnOff={settings.turnOff} />
          </section>
        </>
      ) : null}

      {/* Closed on a plain visit; opened when a result or the next step (Save) arrives inside it. */}
      <SettingsDisclosure
        label={active ? `Change ${active.label} settings` : undefined}
        onToggle={settings.toggleFold}
        open={settings.fold.open}
        ref={disclosure}
      >
        {setup}
      </SettingsDisclosure>
    </div>
  );
}

const REMOTE_ACCESS_PATH = "/settings/remote-access";
const noConfirmation = "Set a password before testing these sign-in settings.";

const REQUIRED_BOXES = [
  { field: "issuer", name: "the sign-in service address" },
  { field: "clientId", name: "the client ID" },
  { field: "label", name: "the name on the button" },
] as const;

/**
 * What the greyed save button waits for, as one line; null when nothing the person can do is missing
 * (the button is live, or the line above already says why testing is not possible).
 */
function saveBlockedReason({
  canTest,
  registrationBlocked,
  testFailed,
  tested,
}: {
  canTest: boolean;
  registrationBlocked: boolean;
  testFailed: boolean;
  tested: boolean;
}): string | null {
  if (!tested) {
    if (!canTest) return null;
    return testFailed ? "Test sign-in must pass before you can save." : "Run Test sign-in first.";
  }
  return registrationBlocked ? "Give these people a password, or remove them, first." : null;
}

/** Where a password is added: each person adds their own, on their own My sign-in page. */
function AddPasswordHint() {
  return (
    <p>
      A person adds their own password under <Link className="underline" href="/settings/password-and-sign-in#owner-password">My sign-in</Link> in Settings. Or remove them
      under <Link className="underline" href="/settings/people">People</Link>.
    </p>
  );
}

function TurnOff({
  busy,
  label,
  people,
  turnOff,
}: {
  busy: boolean;
  label: string;
  people?: string[];
  turnOff: (currentPassword: string) => Promise<ProviderProblemMessage | null>;
}) {
  const [asking, setAsking] = useState(false);
  const [refusal, setRefusal] = useState<ProviderProblemMessage | null>(null);
  const startAsking = () => setAsking(true);
  const stopAsking = () => {
    setAsking(false);
    setRefusal(null);
  };
  const left = [...new Set(people)];
  if (!asking) {
    return (
      <Button onClick={startAsking} tone="outlined">
        Turn off {label}
      </Button>
    );
  }
  return (
    <form
      className="rr-g-stack"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && left.length === 0) {
          setRefusal(null);
          turnOff(String(new FormData(event.currentTarget).get("currentPassword") ?? "")).then(setRefusal);
        }
      }}
    >
      {left.length ? (
        <>
          <OnlyThroughService label={label} names={left} />
          <p>Before you turn it off, each of these people needs to add a password or be removed.</p>
          <AddPasswordHint />
        </>
      ) : (
        <>
          <p>Turn off {label}? People who use it will sign in with their passwords.</p>
          <Field id="provider-off-password" label="Your password">
            <input autoComplete="current-password" id="provider-off-password" name="currentPassword" required type="password" />
          </Field>
        </>
      )}
      {refusal ? <ProviderProblem value={refusal} /> : null}
      <div className="rr-g-form__submit">
        <Button disabled={busy || left.length > 0} tone="danger" type="submit">
          Turn off {label}
        </Button>
        <Button onClick={stopAsking} tone="outlined">
          Cancel
        </Button>
      </div>
    </form>
  );
}

function ProviderFormActions({
  busy,
  canSave,
  canTest,
  missingReason,
  save,
  saveLabel,
  saveReason,
}: {
  busy: boolean;
  canSave: boolean;
  canTest: boolean;
  missingReason: string | null;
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
        <Button aria-describedby={showReason && missingReason ? reasonId : undefined} disabled={busy || !canTest || Boolean(missingReason)} tone="outlined" type="submit">
          Test sign-in
        </Button>
        <Button aria-describedby={showReason ? reasonId : undefined} disabled={busy || !canSave} onClick={save}>
          {saveLabel}
        </Button>
        {showReason ? (
          <p className="rr-g-second" id={reasonId}>
            {saveReason}
          </p>
        ) : null}
      </div>
    </>
  );
}

/** The people who would be left with no way in: one shared row each. */
function OnlyThroughService({ label, names }: { label: string; names: readonly string[] }) {
  return (
    <div className="rr-g-group__body">
      {names.map((name) => (
        <Row key={name} name={<>{name} signs in only with {label}.</>} />
      ))}
    </div>
  );
}

function RegistrationWarning({ activeLabel, people }: { activeLabel: string; people?: string[] }) {
  const dependentNames = [...new Set(people)];
  return (
    <div className="rr-g-stack">
      {dependentNames.length ? (
        <>
          <OnlyThroughService label={activeLabel} names={dependentNames} />
          <p>Before you change these settings, each of these people needs to add a password or be removed.</p>
          <AddPasswordHint />
        </>
      ) : (
        <p>Changing the sign-in service address or Client ID can affect how people sign in.</p>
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
