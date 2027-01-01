// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type ConnectorIconLike } from "@pdpp/brand-react";
import type { ReactNode } from "react";
import { OpenExternalLink } from "@/app/(console)/components/open-external-link.tsx";
import { BROWSER_SESSION_CONNECTION_PARAM } from "../../connect/browser-session/browser-session-query.ts";
import { isUncheckedDefinition, type ConnectorDefinition } from "../../lib/connector-definition.ts";
import { offAtFirstLine } from "../../lib/not-copied-words.ts";
import type { ConnectorReadinessReason } from "../../lib/connector-readiness-contract.ts";
import { DefinitionOriginNote } from "./connector-definition-notice.tsx";
import { Row } from "../../components/row.tsx";
import { extraActionWords, extraReason, isSinglePastedKey } from "../../lib/credential-setup-kind.ts";
import { addWayWords, browserSetupBlock, connectHeading, extraCopy, fileCopy, keyCopy, keyStorageSetupGuide, savedSignInCopy, signInCopy } from "./connect-copy.ts";
import {
  AccountNameField,
  CannotBeAddedHere,
  ConnectTask,
  type ExistingAccount,
  ExistingAccountsNote,
  NewServiceNote,
  CONNECT_ERROR_ID,
  StartFailed,
} from "./connect-parts.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { Steps } from "../../components/steps.tsx";
import { dataHome, savesDataLine } from "./data-home.ts";
import { SubmitButton, type SubmitGate } from "./submit-button.tsx";
import { oneSentencePerLine } from "../../connect/manual-upload/[connectorId]/manual-upload-steps.ts";
import { helpLinkLabel } from "./credential-help.ts";
import { CredentialFields, type CredentialFieldSpec, OptionalSignIn } from "./credential-fields.tsx";

/**
 * The page bodies of "Connect <Name>" for each kind of service. Pages read the
 * server and pass plain facts in; keeping the markup here lets a test render
 * every state of every kind.
 */

interface ServiceFacts {
  readonly accounts: readonly ExistingAccount[];
  readonly connectorKey: string;
  readonly definition?: ConnectorDefinition | undefined;
  readonly icon: ConnectorIconLike | null | undefined;
  readonly name: string;
  /** The kinds a new source of this service starts without. */
  readonly offAtFirst?: readonly string[] | undefined;
  /** The service's own name, for sentences; `name` is the connector's label, for the title. */
  readonly serviceName?: string | undefined;
  readonly tier: string | null;
}

export interface SignInCapture {
  readonly checkboxName: string;
  /** `importHref`: the page that takes the extra as a file. The form then asks for none of its fields. */
  readonly extra?: { readonly label: string; readonly description: string | null; readonly importHref?: string | undefined } | undefined;
  readonly fields: readonly CredentialFieldSpec[];
  readonly required: boolean;
}

/** The boxes the sign-in form still waits for: a required capture always, an optional one only once the save box is ticked and one box filled. */
export function signInGate(capture: SignInCapture | null): SubmitGate | undefined {
  if (!capture || capture.extra?.importHref) return undefined;
  return capture.required ? { enforced: true, fields: capture.fields } : { enforced: false, fields: capture.fields, whenChecked: capture.checkboxName };
}

/** Sign-in services (Amazon, Chase, ...). `repairConnectionId` reconnects an account that exists. */
export function SignInConnectBody({
  blockedReason,
  capture,
  captureUnavailable = false,
  canConnect,
  error,
  repairConnectionId,
  service,
}: {
  blockedReason?: ConnectorReadinessReason | null | undefined;
  canConnect: boolean;
  capture: SignInCapture | null;
  captureUnavailable?: boolean;
  error?: string | undefined;
  repairConnectionId?: string | undefined;
  service: ServiceFacts;
}) {
  const { name } = service;
  const repairMode = Boolean(repairConnectionId);
  if (!(repairMode || canConnect)) {
    const block = browserSetupBlock(name, blockedReason ?? null);
    return <CannotBeAddedHere block={block} connectorKey={service.connectorKey} definition={service.definition} icon={service.icon} name={name} />;
  }
  const accounts = repairMode ? [] : service.accounts;
  return (
    <ConnectTask
        connectorKey={service.connectorKey}
        definition={service.definition}
        icon={service.icon}
        name={name}
        offAtFirst={repairMode ? undefined : service.offAtFirst}
        promise={savesDataLine(name, dataHome())}
        title={repairMode ? `Reconnect ${name}` : connectHeading(name)}
    >
      {captureUnavailable ? <div><p role="alert"><StateMark tone="attention">Sign-in options could not be loaded.</StateMark></p><a href={`/connect/browser-session/${encodeURIComponent(service.connectorKey)}${repairConnectionId ? `?${BROWSER_SESSION_CONNECTION_PARAM}=${encodeURIComponent(repairConnectionId)}` : ""}`}>Try again</a></div> : <div className="grid max-w-xl gap-4 py-4">
        {error ? <StartFailed message={error} sentence="The sign-in could not start. Try again." /> : null}
        <ExistingAccountsNote accounts={accounts} connectorKey={service.connectorKey} />
        <form
          action={`/connect/browser-session/${encodeURIComponent(service.connectorKey)}/start`}
          className="grid gap-4"
          method="post"
        >
          {repairConnectionId ? <input name="connection_id" type="hidden" value={repairConnectionId} /> : null}
          <NewServiceNote name={name} tier={service.tier} />
          <Steps
            steps={[
              ...(capture?.required ? [{
                content: (
                  <>
                    <AccountNameField accounts={accounts} fieldName="display_name" name={name} />
                    <CredentialFields errorId={error ? CONNECT_ERROR_ID : undefined} fields={capture.fields} idPrefix="sign-in" required />
                    <p className="pdpp-caption text-muted-foreground">{signInCopy.storage(name, dataHome())}</p>
                    <input name="credential_capture_required" type="hidden" value="1" />
                  </>
                ),
                state: "current" as const,
                title: addWayWords(null),
              }] : []),
              {
                content: (
                  <>
                    {capture?.required ? null : <AccountNameField accounts={accounts} fieldName="display_name" name={name} />}
                    <p className="rr-g-second">{capture?.required ? signInCopy.leadAfterPassword(name) : signInCopy.lead(name)}</p>
                    <div>
                      <SubmitButton gate={signInGate(capture)}>{repairMode ? `Reconnect ${name}` : signInCopy.button(name)}</SubmitButton>
                    </div>
                    {capture?.extra?.importHref ? repairMode ? null : (
                      <Row href={capture.extra.importHref} label="add-extra" name={extraActionWords(capture.extra.label, false)} second={extraReason(capture.extra.description)} />
                    ) : capture && !capture.required ? (
                      <OptionalSignIn checkboxName={capture.checkboxName} errorId={error ? CONNECT_ERROR_ID : undefined} extra={capture.extra} fields={capture.fields} home={dataHome()} name={name} />
                    ) : null}
                  </>
                ),
                state: "current" as const,
                title: signInCopy.signInStep(name),
              },
            ]}
          />
        </form>
      </div>}
    </ConnectTask>
  );
}

/** Key services (YNAB, Notion, ...). */
export function KeyConnectBody({
  credentialKind,
  action,
  blockers,
  connectionId,
  displayNameParam,
  error,
  extra,
  fields,
  fileUploadForm,
  helpUrl,
  keyIsOptional,
  mode,
  service,
  storageReady,
}: {
  action: (formData: FormData) => void | Promise<void>;
  blockers: readonly { key: string }[];
  connectionId?: string | undefined;
  displayNameParam?: string | undefined;
  error?: string | undefined;
  credentialKind: string;
  /** Set when the capture is an optional extra, not a sign-in: the connector's own words for it. */
  extra?: { readonly label: string; readonly description: string | null; readonly submitLabel: string | null } | undefined;
  fields: readonly CredentialFieldSpec[];
  fileUploadForm?: ((fallback: ReactNode, firstStepIntro: ReactNode) => ReactNode) | undefined;
  helpUrl: string | null;
  /** True when the server says a blank submission is valid. */
  keyIsOptional: boolean;
  /** "new" creates an account; "draft-retry" keeps the name chosen before; "replace" swaps the key of an account. */
  mode: "draft-retry" | "new" | "replace";
  service: ServiceFacts;
  storageReady: boolean;
}) {
  const { name } = service;
  const reconnecting = mode !== "new";
  const isKey = isSinglePastedKey({ kind: credentialKind, fields });
  const copy = isKey ? keyCopy : savedSignInCopy;
  const helpLabel = helpUrl ? helpLinkLabel(helpUrl) : null;
  const helpLink = helpUrl && helpLabel ? (
    <OpenExternalLink
      className="underline decoration-dotted underline-offset-4"
      href={helpUrl}
      rel="noopener noreferrer"
      target="_blank"
    >
      {helpLabel}
    </OpenExternalLink>
  ) : null;
  const accounts = connectionId ? [] : service.accounts;
  const offAtFirst = mode === "new" ? service.offAtFirst : undefined;
  const form = (content: ReactNode) => (
    <form action={action} className="grid gap-4">
      <input name="connector_id" type="hidden" value={service.connectorKey} />
      {connectionId ? <input name="connection_id" type="hidden" value={connectionId} /> : null}
      {accounts.length === 0 && displayNameParam && mode !== "replace" ? (
        <input name="display_name" type="hidden" value={displayNameParam} />
      ) : null}
      <NewServiceNote name={name} tier={service.tier} />
      {content}
    </form>
  );
  const credentialForm = form(extra ? (
  <>
    {mode === "replace" ? null : <AccountNameField accounts={accounts} fieldName="display_name" name={name} />}
    <CredentialFields errorId={error ? CONNECT_ERROR_ID : undefined} fields={fields} idPrefix="key" required={false} />
    {helpLink}
    <p className="rr-g-second">{extraCopy.storage}</p>
    <div>
      <SubmitButton gate={{ enforced: false, fields }}>{extra.submitLabel ?? extraCopy.button}</SubmitButton>
    </div>
  </>
) : (
  <Steps
    steps={[
      ...(isKey && helpLink ? [{
        content: (
          <>
            <p className="rr-g-second">{keyCopy.lead(name)}</p>
            {helpLink}
          </>
        ),
        state: "current" as const,
        title: keyCopy.getKey,
      }] : []),
      {
        content: (
          <>
            {mode === "replace" ? (
              <p className="text-foreground">{copy.sameAccount}</p>
            ) : (
              <AccountNameField accounts={accounts} fieldName="display_name" name={name} />
            )}
            <CredentialFields errorId={error ? CONNECT_ERROR_ID : undefined} fields={fields} idPrefix="key" required={!keyIsOptional} />
            {isKey ? null : helpLink}
            <p className="pdpp-caption text-muted-foreground">{copy.storage(name, dataHome())}</p>
            <div>
              <SubmitButton gate={{ enforced: !keyIsOptional, fields }}>{reconnecting ? `Reconnect ${name}` : keyCopy.button(name)}</SubmitButton>
            </div>
          </>
        ),
        state: "current" as const,
        title: isKey ? keyCopy.pasteKey : addWayWords(credentialKind),
      },
    ]}
  />
));
  return (
    <ConnectTask
        connectorKey={service.connectorKey}
        definition={fileUploadForm && storageReady ? undefined : service.definition}
        description={extra?.description ?? undefined}
        icon={service.icon}
        lastCrumb={connectionId && mode === "replace" ? { href: `/data-sources/${encodeURIComponent(connectionId)}`, label: name } : undefined}
        name={name}
        showDefinitionRemoval={mode !== "replace" && !fileUploadForm}
        offAtFirst={fileUploadForm ? undefined : offAtFirst}
        promise={storageReady && !fileUploadForm ? savesDataLine(name, dataHome()) : undefined}
        technicalFold={storageReady ? undefined : (
          <ul className="grid gap-1">
            {blockers.map((blocker) => (
              <li key={blocker.key}>
                <code>{blocker.key}</code>
              </li>
            ))}
          </ul>
        )}
        title={extra ? extra.label : reconnecting ? `Reconnect ${name}` : connectHeading(name)}
    >
      <div className="grid max-w-xl gap-4 py-4">
        {error ? <StartFailed message={error} sentence={extra ? extraCopy.failed : isKey ? "The key could not be saved. Try again." : "The sign-in details could not be saved. Try again."} /> : null}
        {storageReady ? (
          <>
            {fileUploadForm ? fileUploadForm(credentialForm, accounts.length || offAtFirst?.length || isUncheckedDefinition(service.definition?.origin) ? (
              <div className="rr-g-second">
                <DefinitionOriginNote definition={service.definition} />
                {offAtFirst?.length ? <p data-testid="off-at-first">{offAtFirstLine(offAtFirst)}</p> : null}
                <ExistingAccountsNote accounts={accounts} compact connectorKey={service.connectorKey} />
              </div>
            ) : null) : <>
              <ExistingAccountsNote accounts={accounts} connectorKey={service.connectorKey} />
              {credentialForm}
            </>}
          </>
        ) : (
          <div className="grid gap-2" data-testid="key-storage-not-ready">
            <p className="text-foreground">{extra ? extraCopy.storageNotReady : copy.storageNotReady}</p>
            <p className="text-muted-foreground">
              {keyCopy.storageNotReadyNext}{" "}
              The{" "}
              <OpenExternalLink
                className="underline underline-offset-4"
                href={keyStorageSetupGuide}
                rel="noopener noreferrer"
                target="_blank"
              >install guide</OpenExternalLink> shows how.
            </p>
          </div>
        )}
      </div>
    </ConnectTask>
  );
}

/** File services (Apple Health, WhatsApp, ...): the two numbered steps around the file form. */
export function FileConnectBody({
  form,
  instructions,
  service,
  title,
}: {
  form: ReactNode;
  instructions: { links: readonly { href: string; label: string }[]; steps: readonly string[] };
  service: ServiceFacts;
  title?: string | undefined;
}) {
  const { name } = service;
  // The label (`name`) is the title's; the sentences name the service once.
  const words = service.serviceName ?? name;
  return (
    <ConnectTask
        connectorKey={service.connectorKey}
        definition={service.definition}
        description={fileCopy.lead(words)}
        icon={service.icon}
        name={name}
        offAtFirst={service.offAtFirst}
        promise={savesDataLine(words, dataHome())}
        title={title}
    >
      <div className="grid max-w-2xl gap-6 py-4">
        <Steps
          steps={[
            {
              content: (
                <>
                  {instructions.steps.length > 0 ? (
                    <ol className="grid list-none gap-1 pdpp-body text-muted-foreground" data-testid="export-steps">
                      {instructions.steps.flatMap(oneSentencePerLine).map((sentence, index) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of sentences; the same sentence may repeat.
                        <li key={`${index}-${sentence}`}>{sentence.replaceAll(/PDPP/giu, "DataConnect")}</li>
                      ))}
                    </ol>
                  ) : null}
                  {instructions.links.length > 0 ? (
                    <ul className="grid gap-1" data-testid="export-links">
                      {instructions.links.map((link) => (
                        <li key={link.href}>
                          <OpenExternalLink
                            className="pdpp-caption inline-flex min-h-11 items-center underline decoration-dotted underline-offset-4"
                            href={link.href}
                            rel="noopener noreferrer"
                            target="_blank"
                          >
                            {link.label}
                          </OpenExternalLink>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </>
              ),
              state: "current",
              title: fileCopy.exportStep,
            },
            { content: form, state: "current", title: fileCopy.chooseStep },
          ]}
        />
      </div>
    </ConnectTask>
  );
}
