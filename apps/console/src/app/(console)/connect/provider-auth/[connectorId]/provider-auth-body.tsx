// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ConnectorDefinition } from "../../../lib/connector-definition.ts";
import { PendingButton } from "../../../components/pending-button.tsx";
import { type ConnectorIconLike } from "@pdpp/brand-react";
import { ConnectTask, ExistingAccountsNote, type ExistingAccount, NewServiceNote, StartFailed } from "../../../sources/add/connect-parts.tsx";

export function ProviderAuthBody({ connectorId, displayName, connectorIcon, error, accounts = [], kinds = [], offAtFirst, tier, definition, returning }: { connectorId: string; displayName: string; connectorIcon?: ConnectorIconLike | null; error?: string; accounts?: readonly ExistingAccount[]; kinds?: readonly string[]; offAtFirst?: readonly string[]; tier?: string | null; definition?: ConnectorDefinition | undefined; returning?: boolean }) {
  return <ConnectTask connectorKey={connectorId} definition={definition} icon={connectorIcon} name={displayName} offAtFirst={offAtFirst} description={`${displayName} will ask you to sign in and to allow DataConnect to read your account. DataConnect never sees your ${displayName} password.`}>
    <section className="grid max-w-xl gap-4">
      <ExistingAccountsNote accounts={accounts} connectorKey={connectorId} />
      {kinds.length > 0 ? <p className="text-muted-foreground">It will copy: {kinds.join(", ")}.</p> : null}
      <NewServiceNote name={displayName} tier={tier} />
      {error ? <StartFailed message={error} sentence={`${displayName} couldn’t be reached. Try again.`} /> : null}
      <form action={`/connect/provider-auth/${encodeURIComponent(connectorId)}/start${returning ? "?returning=1" : ""}`} method="post">
        <PendingButton tone="filled" pendingLabel="Working…">Continue to {displayName}</PendingButton>
      </form>
    </section>
  </ConnectTask>;
}
