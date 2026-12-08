"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { use, useState, useTransition } from "react";
import { updateConnectorAction } from "../add/connector-install-actions.ts";
import { ACTION_ERROR_COPY } from "./source-detail-copy.ts";
import { Button } from "../../components/button.tsx";

export interface SourceUpdateModel {
  /** False when the offer comes from a kept list that DataConnect has not re-checked: the newest version is not confirmed. */
  confirmed: boolean;
  connectorKey: string;
  currentVersion: string;
  otherSources: string[];
  /** The release the person is shown. The update is refused if the current target differs. */
  targetDigest: string;
  targetVersion: string;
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
  // The release the server refused. The notice stays beside the offer after the page re-reads, so the person sees
  // that it changed and reads the current offer before confirming anything.
  const [refused, setRefused] = useState<{ digest: string } | null>(null);
  // Until the page shows a different release than the refused one, the button would ask for it again: it waits.
  const awaitingCurrentOffer = refused !== null && refused.digest === model.targetDigest;
  return (
    <div className="mb-6 pdpp-body text-muted-foreground">
      <p>
        {refused ? <span role="status">{RELEASE_CHANGED_NOTICE} </span> : null}
        {awaitingCurrentOffer ? "Checking the current version…" : offerSentence(model, displayName, mayFix, refused !== null)}
      </p>
      {model.otherSources.length > 0 && !awaitingCurrentOffer ? (
        <p className="mt-1">It also updates {formatNames(model.otherSources)}.</p>
      ) : null}
      <div className="mt-3 flex flex-col items-start gap-2">
        <Button tone="outlined"
          aria-label={`Update ${displayName}`}
          disabled={pending || awaitingCurrentOffer}
          onClick={() => {
            setError(null);
            setRefused(null);
            setUpdated(false);
            startTransition(async () => {
              const result = await updateConnectorAction(model.connectorKey, model.targetDigest);
              if (!result.ok) {
                if (result.reason === "release_changed") {
                  setRefused({ digest: model.targetDigest });
                  router.refresh();
                  return;
                }
                setError(result.message);
                return;
              }
              setUpdated(true);
              router.refresh();
            });
          }}
          type="button"
        >
          {pending ? "Updating…" : mayFix ? `Update ${displayName}` : "Update"}
        </Button>
        {updated ? <span>Updated. Refreshing…</span> : null}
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

/**
 * The words of an offer. This page says no version numbers (the words contract keeps them to Settings), so the
 * release is told apart by what the person has already seen: after a refusal the offer that follows is "newer".
 */
function offerSentence(model: SourceUpdateModel, displayName: string, mayFix: boolean, afterRefusal: boolean): string {
  if (!model.confirmed) {
    return `DataConnect could not confirm the newest update for ${displayName}.${mayFix ? " The last list it saw has one that may fix this." : " The last list it saw has one."} It checks again before updating, and stops if a different one is now current.`;
  }
  const noun = afterRefusal ? "A newer update" : "An update";
  return mayFix ? `${noun} for ${displayName} is available and may fix this.` : `${noun} for ${displayName} is ready.`;
}

/** Shown beside the offer after the server refused the release this page showed. */
const RELEASE_CHANGED_NOTICE = "The update changed after this page loaded. Nothing was updated.";

function formatNames(names: readonly string[]): string {
  if (names.length < 2) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}
