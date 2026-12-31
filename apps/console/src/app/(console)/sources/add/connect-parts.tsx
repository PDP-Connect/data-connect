// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Callout } from "@pdpp/operator-ui/components/primitives";
import { navTrail } from "../../components/navigation-trail.ts";
import { connectErrorWords } from "../../lib/connect-error-words.ts";
import { IcInput, type ConnectorIconLike } from "@pdpp/brand-react";
import { formatCount } from "@pdpp/display/plain-words";
import { BoundedLoading } from "../../components/bounded-loading.tsx";
import { TaskPage } from "../../components/page-kinds.tsx";
import Link from "next/link";
import { LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import { SourceSetupLink } from "./source-setup-link.tsx";
import { RetrySourceSetup } from "./retry-source-setup.tsx";
import { isUncheckedDefinition, type ConnectorDefinition } from "../../lib/connector-definition.ts";
import { DefinitionOriginNote, DefinitionRemoval } from "./connector-definition-notice.tsx";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { offAtFirstLine } from "../../lib/not-copied-words.ts";
import { DEFAULT_LANGUAGE } from "../../history/day-cut.ts";
import { accountCopy, addSourceBlockCopy, type AddSourceBlock, connectHeading, gettingReadyCopy, keyStorageSettings, isNewService, newServiceNote } from "./connect-copy.ts";

export interface ExistingAccount {
  readonly connectionId: string;
  readonly displayName: string;
}

/**
 * "Connect <Name>": the setup steps' page (a TaskPage): one logo, the name once, the step, a way back to
 * the list, then the step's content.
 */
export function ConnectTask({
  connectorKey,
  definition,
  description,
  icon,
  name,
  title,
  step,
  lastCrumb,
  offAtFirst = [],
  promise,
  showDefinitionRemoval = true,
  technicalFold,
  children,
}: {
  /** Where the copy will live ("This saves your Steam data on this computer."), under the page's lead. */
  promise?: string | undefined;
  /** The kinds a new source starts without; only where one is added. */
  offAtFirst?: readonly string[] | undefined;
  /** The removal box belongs where a source is added; a page for a new key leaves it out. */
  showDefinitionRemoval?: boolean;
  /** Raw facts for whoever runs the server; folded at the foot. */
  technicalFold?: ReactNode;
  /** The trail's last step. Default: "Add a data source"; a source's own page names the source. */
  lastCrumb?: { href: string; label: string } | undefined;
  connectorKey: string;
  definition?: ConnectorDefinition | undefined;
  description?: ReactNode;
  icon: ConnectorIconLike | null | undefined;
  name: string;
  title?: string;
  step?: string;
  children?: ReactNode;
}) {
  return (
    <TaskPage
      intro={step || description || promise || offAtFirst.length || isUncheckedDefinition(definition?.origin) ? <>{step ? <span className="rr-g-step">{step}</span> : null}{description}{promise ? <span className="block">{promise}</span> : null}{offAtFirst.length ? <span className="block" data-testid="off-at-first">{offAtFirstLine(offAtFirst)}</span> : null}<DefinitionOriginNote definition={definition} /></> : undefined}
      technicalFold={technicalFold}
      mark={<ConnectorMark connectorId={connectorKey} icon={icon} name={name} />}
      title={title ?? connectHeading(name)}
      trail={navTrail("/data-sources", ...(lastCrumb ? [lastCrumb] : [{ href: "/data-sources/add", label: "Add a data source" }, { label: title ?? connectHeading(name) }]))}
    >
      {children}
      {showDefinitionRemoval ? <DefinitionRemoval definition={definition} name={name} /> : null}
    </TaskPage>
  );
}

/** The one fold these pages allow: authored words for the cause, one step away. The server's own message is never shown (it can echo a typed key). */
export function WentWrong({ message }: { message: string }) {
  return (
    <details className="pdpp-caption text-muted-foreground">
      <summary className="inline-flex min-h-11 cursor-pointer items-center underline decoration-dotted underline-offset-4">
        {gettingReadyCopy.whatWentWrong}
      </summary>
      <p className="mt-1 break-words">{connectErrorWords(message)}</p>
    </details>
  );
}

/** The id the fields point at (aria-describedby) when the form was rejected. */
export const CONNECT_ERROR_ID = "connect-error";

/** A failed start: one plain sentence, the cause in authored words under "What went wrong". */
export function StartFailed({
  detail,
  message,
  sentence,
}: { sentence: string } & ({ detail: string; message?: never } | { detail?: never; message: string })) {
  return (
    <div id={CONNECT_ERROR_ID}>
      <Callout className="grid gap-2 text-destructive" live="assertive" tone="danger">
        <p className="pdpp-caption">{sentence}</p>
        <p className="pdpp-caption break-words">{detail ?? connectErrorWords(message)}</p>
      </Callout>
    </div>
  );
}

/** Tier development or preview: moved here from the badge on the list. */
export function NewServiceNote({ name, tier }: { name: string; tier: string | null | undefined }) {
  if (!isNewService(tier)) return null;
  return (
    <p className="rr-g-second" data-testid="new-service-note">
      {newServiceNote(name)}
    </p>
  );
}

/** "You already have <name>. This adds another account." with the name field. */
export function ExistingAccountsNote({ accounts, compact = false, connectorKey }: { accounts: readonly ExistingAccount[]; compact?: boolean; connectorKey: string }) {
  if (accounts.length === 0) return null;
  const shown = compact ? accounts.slice(0, 2) : accounts;
  const more = accounts.length - shown.length;
  return (
    <p className="pdpp-caption text-muted-foreground" data-testid="existing-accounts-note">
      {accountCopy.already}{" "}
      {shown.map((account, index) => (
        <span key={account.connectionId}>
          {index > 0 ? (index === shown.length - 1 && more === 0 ? " and " : ", ") : ""}
          <Link className="text-foreground underline underline-offset-2" href={`/data-sources/${encodeURIComponent(connectorKey)}?connection_id=${encodeURIComponent(account.connectionId)}`}>
            {account.displayName}
          </Link>
        </span>
      ))}
      {more > 0 ? " and " + formatCount(more, DEFAULT_LANGUAGE) + " more" : null}
      . {accountCopy.addsAnother}
    </p>
  );
}

/** Shown only when the person already has an account of this service. */
export function AccountNameField({
  accounts,
  fieldName,
  name,
}: {
  accounts: readonly ExistingAccount[];
  fieldName: string;
  name: string;
}) {
  if (accounts.length === 0) return null;
  return (
    <label className="grid gap-1" htmlFor={`account-name-${fieldName}`}>
      <span className="pdpp-eyebrow">{accountCopy.nameLabel}</span>
      <IcInput
        className="min-h-11"
        id={`account-name-${fieldName}`}
        maxLength={200}
        name={fieldName}
        placeholder={accountCopy.namePlaceholder(name)}
      />
    </label>
  );
}

/** Keep the service heading and put its next step beside the reason. */
export function CannotBeAddedHere({
  block,
  connectorKey,
  definition,
  icon,
  name,
}: {
  block?: AddSourceBlock;
  connectorKey?: string;
  definition?: ConnectorDefinition | undefined;
  icon?: ConnectorIconLike | null | undefined;
  name: string;
}) {
  const why = block ?? addSourceBlockCopy(name, "unchecked");
  const message = <p className="text-foreground" role={why.autoCheck ? "status" : undefined}>{why.message}</p>;
  const retry = why.checkAgain ? <RetrySourceSetup autoCheck={why.autoCheck} /> : null;
  return (
    <ConnectTask
      connectorKey={connectorKey ?? name}
      definition={definition}
      icon={icon}
      name={name}
      technicalFold={why.settings?.length ? <p className="break-words">{keyStorageSettings(why.settings)}</p> : undefined}
      title={name}
    >
      <div className="rr-g-stack" data-testid="cannot-be-added-here">
        {why.autoCheck ? <BoundedLoading><div className="rr-g-stack">{message}{retry}</div></BoundedLoading> : message}
        <div className="rr-g-buttons">
          {why.links.map((link, index) => <SourceSetupLink key={link.href} link={link} tone={index === 0 ? "filled" : "outlined"} />)}
          {why.autoCheck ? null : retry}
        </div>
      </div>
    </ConnectTask>
  );
}

/** Quiet activity mark shared by opening and copying; still in reduced motion. */
export function ConnectWorkingMark({ label }: { label: string }) {
  return <div aria-label={label} role="status"><LoaderCircle aria-hidden="true" className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none" /></div>;
}
