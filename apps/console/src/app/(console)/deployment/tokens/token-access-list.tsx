"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "../../components/pending-button.tsx";
import { Menu } from "@base-ui/react/menu";
import type { ReactNode } from "react";
import { useState } from "react";
import type { OwnerIssuedClient } from "../../lib/ref-client.ts";
import { revokeOwnerClientTokenAction, revokeOwnerTokenAction } from "./actions.ts";
import { Button } from "../../components/button.tsx";

export interface AccessTokenRow extends OwnerIssuedClient {
  createdLabel: string;
  details?: ReactNode;
  lastUsedLabel: string;
}

export function TokenAccessList({ tokens }: { tokens: AccessTokenRow[] }) {
  if (tokens.length === 0) {
    return <p className="border-y border-border/70 py-4 rr-g-text-body text-muted-foreground">No access tokens yet.</p>;
  }

  return (
    <>
      <div className="hidden grid-cols-[minmax(8rem,1.3fr)_minmax(6rem,1fr)_minmax(7rem,1fr)_minmax(7rem,1fr)_2.75rem] border-y border-border/70 py-2 rr-g-text-small text-muted-foreground sm:grid">
        <span>Name</span><span>What it can read</span><span>Created</span><span>Last used</span><span />
      </div>
      <ul className="divide-y divide-border/70 border-b border-border/70">
        {tokens.map((token) => (
          <TokenAccessRow key={token.client_id} token={token} />
        ))}
      </ul>
    </>
  );
}

export function ConfirmTokenRevoke({ clientId, tokenIdPublic }: { clientId: string; tokenIdPublic: string }) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) {
    return (
      <Button tone="danger" onClick={() => setConfirming(true)} type="button">
        Revoke this access token
      </Button>
    );
  }
  return (
    <fieldset className="grid gap-2 border-0 p-0 sm:max-w-lg">
      <legend className="rr-g-text-small text-muted-foreground">Confirm access token revocation</legend>
      <p className="rr-g-text-body text-foreground">Revoke this access token? It will stop working, while the other tokens keep working.</p>
      <div className="flex flex-wrap gap-2">
        <form action={revokeOwnerClientTokenAction}>
          <input name="client_id" type="hidden" value={clientId} />
          <input name="token_id_public" type="hidden" value={tokenIdPublic} />
          <PendingButton tone="danger" type="submit" pendingLabel="Removing…">
            Confirm revoke
          </PendingButton>
        </form>
        <Button tone="outlined" onClick={() => setConfirming(false)} type="button">
          Cancel
        </Button>
      </div>
    </fieldset>
  );
}

function TokenAccessRow({ token }: { token: AccessTokenRow }) {
  const [confirmingRevoke, setConfirmingRevoke] = useState(false);

  return (
    <li className="grid min-w-0 grid-cols-[minmax(0,1fr)_2.75rem] gap-x-2 py-3 sm:grid-cols-[minmax(8rem,1.3fr)_minmax(6rem,1fr)_minmax(7rem,1fr)_minmax(7rem,1fr)_2.75rem] sm:items-center">
      <div className="min-w-0">
        <p className="truncate rr-g-text-body text-foreground">{token.client_name ?? "Unnamed access token"}</p>
        <p className="rr-g-text-small text-muted-foreground sm:hidden">Can read everything</p>
      </div>
      <p className="hidden rr-g-text-small text-muted-foreground sm:block">Everything</p>
      <p className="rr-g-text-small tabular-nums text-muted-foreground">
        <span className="sm:hidden">Created </span>{token.createdLabel}
      </p>
      <p className="rr-g-text-small text-muted-foreground">
        <span className="sm:hidden">Last used </span>{token.lastUsedLabel}
      </p>
      <div className="col-start-2 row-start-1 sm:col-auto sm:row-auto">
        <Menu.Root>
          <Menu.Trigger
            aria-label={`More actions for ${token.client_name ?? "access token"}`}
            className="inline-flex size-11 items-center justify-center rounded-control text-xl text-muted-foreground hover:bg-muted"
            type="button"
          >
            …
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner className="z-50" sideOffset={6}>
              <Menu.Popup className="min-w-40 rounded-control border border-border bg-background p-1 shadow-lg">
                <Menu.Item
                  className="flex min-h-11 cursor-pointer items-center rounded px-3 rr-g-text-small text-destructive outline-none data-[highlighted]:bg-muted"
                  onClick={() => setConfirmingRevoke(true)}
                >
                  Revoke
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>
      {token.details ? <div className="col-span-full min-w-0">{token.details}</div> : null}
      {confirmingRevoke ? (
        <div aria-labelledby={`revoke-title-${token.client_id}`} aria-modal="true" className="col-span-full rounded-control border border-border-strong p-3" role="alertdialog">
          <p className="rr-g-text-body text-foreground" id={`revoke-title-${token.client_id}`}>
            Revoke “{token.client_name ?? "Unnamed access token"}”? This access token and its active credentials will stop working.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <form action={revokeOwnerTokenAction}>
              <input name="client_id" type="hidden" value={token.client_id} />
              <PendingButton tone="danger" type="submit" pendingLabel="Removing…">
                Revoke access token
              </PendingButton>
            </form>
            <Button tone="outlined"
              onClick={() => setConfirmingRevoke(false)}
              type="button"
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
