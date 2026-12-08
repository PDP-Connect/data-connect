"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { use, useState, useTransition } from "react";
import { updateConnectorAction } from "../add/connector-install-actions.ts";
import { approveOfferedConnectorUpdate } from "../add/approve-offered-connector-update.ts";
import type { HeldUpdateView } from "../../lib/connector-auto-update-contract.ts";
import { HELD_UPDATE_BUTTON, heldUpdateSentence, UPDATE_NEEDS_REVIEW } from "../../lib/connector-auto-update-words.ts";
import { ACTION_ERROR_COPY } from "./source-detail-copy.ts";
import { Button } from "../../components/button.tsx";

export interface SourceUpdateModel {
  connectorKey: string;
  currentVersion: string | null;
  /** The update waits for the person: why. Absent when updates are not automatic. */
  held?: HeldUpdateView | null;
  blocked?: boolean;
  targetDigest?: string;
  otherSources: string[];
  targetVersion: string | null;
  reviewOnly?: true;
}

export function SourceUpdateSlot({
  demoModel,
  displayName,
  mayFix = false,
  updates,
  version,
}: {
  demoModel: SourceUpdateModel | null | "unavailable";
  displayName: string;
  /** The last sync could not run because of the connector: say an update may fix it, and name the button after the source. */
  mayFix?: boolean;
  updates?: Promise<SourceUpdateModel | null | "unavailable">;
  version: string | null;
}) {
  if (demoModel === "unavailable") return <p role="alert">Could not check for data source updates. Reload this page to try again.</p>;
  if (demoModel) {
    return <SourceUpdateSection displayName={displayName} mayFix={mayFix} model={demoModel} />;
  }
  if (!updates) return null;
  return <ResolvedSourceUpdate displayName={displayName} mayFix={mayFix} updates={updates} version={version} />;
}

function ResolvedSourceUpdate({
  displayName,
  mayFix,
  updates,
  version,
}: {
  displayName: string;
  mayFix: boolean;
  updates: Promise<SourceUpdateModel | null | "unavailable">;
  version: string | null;
}) {
  return <SourceUpdateSlotResolved displayName={displayName} mayFix={mayFix} model={use(updates)} version={version} />;
}

function SourceUpdateSlotResolved({
  displayName,
  mayFix,
  model,
}: {
  displayName: string;
  mayFix: boolean;
  model: SourceUpdateModel | null | "unavailable";
  version: string | null;
}) {
  if (model === "unavailable") return <p role="alert">Could not check for data source updates. Reload this page to try again.</p>;
  return model ? <SourceUpdateSection displayName={displayName} mayFix={mayFix} model={model} /> : null;
}

function SourceUpdateSection({ displayName, mayFix = false, model }: { displayName: string; mayFix?: boolean; model: SourceUpdateModel }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [updated, setUpdated] = useState(false);
  return (
    <div className="mb-6">
      <p className="pdpp-body text-muted-foreground">
        {model.blocked && !model.held ? UPDATE_NEEDS_REVIEW : model.held
          ? heldUpdateSentence(displayName, model.held)
          : mayFix ? `An update for ${displayName} is available and may fix this.` : `An update for ${displayName} is ready.`}
      </p>
      {model.otherSources.length > 0 ? (
        <p className="pdpp-body mt-1 text-muted-foreground">It also updates {formatNames(model.otherSources)}.</p>
      ) : null}
      <div className="mt-3 flex flex-col items-start gap-2">
        {model.reviewOnly ? null : <Button tone="outlined"
          aria-label={`Update ${displayName}`}
          disabled={pending}
          onClick={() => {
            setError(null);
            setUpdated(false);
            startTransition(async () => {
              const digest = model.held?.digest ?? model.targetDigest;
              const result = digest
                ? await approveOfferedConnectorUpdate(model.connectorKey, digest)
                : await updateConnectorAction(model.connectorKey);
              if (!result.ok) {
                setError(result.message);
                if (result.reason === "release_changed") router.refresh();
                return;
              }
              setUpdated(true);
              router.refresh();
            });
          }}
          type="button"
        >
          {pending ? "Updating…" : mayFix && !model.held ? `Update ${displayName}` : HELD_UPDATE_BUTTON}
        </Button>}
        {updated ? <span className="pdpp-body text-muted-foreground">Updated. Refreshing…</span> : null}
        {error ? (
          <div className="text-sm text-destructive" role="alert">
            <p>{ACTION_ERROR_COPY}</p>
            <details className="mt-1 text-muted-foreground">
              <summary className="cursor-pointer">What went wrong</summary>
              <code className="mt-1 block break-words font-mono text-xs">{error}</code>
            </details>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function formatNames(names: readonly string[]): string {
  if (names.length < 2) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}
