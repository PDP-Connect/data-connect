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
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <div className="mb-6">
      <p className="pdpp-body text-muted-foreground">{offerSentence(model, displayName, mayFix)}</p>
      {model.otherSources.length > 0 ? (
        <p className="pdpp-body mt-1 text-muted-foreground">It also updates {formatNames(model.otherSources)}.</p>
      ) : null}
      <div className="mt-3 flex flex-col items-start gap-2">
        <Button tone="outlined"
          aria-label={`Update ${displayName}`}
          disabled={pending}
          onClick={() => {
            setError(null);
            setNotice(null);
            setUpdated(false);
            startTransition(async () => {
              const result = await updateConnectorAction(model.connectorKey, model.targetDigest);
              if (!result.ok) {
                if (result.reason === "release_changed") {
                  // The newest version moved since this page loaded: say so, and show the current offer.
                  setNotice(result.message);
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
        {notice ? <p className="pdpp-body text-muted-foreground" role="status">{notice}</p> : null}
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

function offerSentence(model: SourceUpdateModel, displayName: string, mayFix: boolean): string {
  if (!model.confirmed) {
    return `DataConnect could not confirm the newest version of ${displayName}. The last list it saw offered version ${model.targetVersion}${mayFix ? ", which may fix this" : ""}. It checks again before updating, and stops if a different version is now current.`;
  }
  return mayFix ? `An update for ${displayName} is available and may fix this.` : `An update for ${displayName} is ready.`;
}

function formatNames(names: readonly string[]): string {
  if (names.length < 2) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}
