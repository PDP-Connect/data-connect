"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { joinList } from "@pdpp/display/plain-words";
import { usePersonDate } from "../../history/person-date-context.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useState, useTransition } from "react";
import { updateConnectorAction } from "../add/connector-install-actions.ts";
import type { HeldUpdateView } from "../../lib/connector-auto-update-contract.ts";
import { HELD_UPDATE_BUTTON, heldUpdateSentence, UPDATE_NEEDS_REVIEW } from "../../lib/connector-auto-update-words.ts";
import { ACTION_ERROR_COPY } from "./source-detail-copy.ts";
import { Button } from "../../components/button.tsx";
import { TryAgain } from "../../components/try-again.tsx";

export interface SourceUpdateModel {
  /** False when the offer comes from a kept list that DataConnect has not re-checked: the newest version is not confirmed. */
  confirmed: boolean;
  connectorKey: string;
  currentVersion: string | null;
  /** The update waits for the person: why. Absent when updates are not automatic. */
  held?: HeldUpdateView | null;
  automatic?: boolean;
  accountsIncomplete?: boolean;
  blocked?: boolean;
  otherSources: string[];
  /** The release the person is shown. The update is refused if the current target differs. */
  targetDigest: string;
  targetVersion: string;
}

type Offer = SourceUpdateModel | null | "unavailable";
/**
 * The offer the server refused. It lives in the slot, which stays on the page when the offer goes away. It is tied to
 * that one reading of the catalog (`offer`): a newer, confirmed reading that shows the same release clears it.
 */
type Refused = { digest: string; offer: SourceUpdateModel } | null;

/** The refusal that still applies to what the page shows now. */
function activeRefusal(refused: Refused, model: SourceUpdateModel | null): Refused {
  const confirmedAgain = refused && model && model !== refused.offer && model.confirmed && model.targetDigest === refused.digest;
  return confirmedAgain ? null : refused;
}

export function SourceUpdateSlot({
  demoModel,
  displayName,
  mayFix = false,
  updates,
  version,
}: {
  demoModel: Offer;
  displayName: string;
  /** The last sync could not run because of the connector: say an update may fix it, and name the button after the source. */
  mayFix?: boolean;
  updates?: Promise<Offer>;
  version: string | null;
}) {
  // The notice for a refused release belongs to the slot, not to the offer: a refresh can leave no offer at all
  // (the release was withdrawn), and the person must still read that nothing was updated.
  const [refused, setRefused] = useState<Refused>(null);
  const shared = { displayName, mayFix, onRefused: setRefused, refused };
  if (demoModel) return <SourceUpdateOffer {...shared} model={demoModel} />;
  if (!updates) return <SourceUpdateOffer {...shared} model={null} />;
  return <ResolvedSourceUpdate {...shared} updates={updates} version={version} />;
}

interface Shared {
  displayName: string;
  mayFix: boolean;
  onRefused: (refused: Refused) => void;
  refused: Refused;
}

function ResolvedSourceUpdate({ updates, ...shared }: Shared & { updates: Promise<Offer>; version: string | null }) {
  return <SourceUpdateOffer {...shared} model={use(updates)} />;
}

function SourceUpdateOffer({ model, ...unchecked }: Shared & { model: Offer }) {
  const shared = { ...unchecked, refused: activeRefusal(unchecked.refused, model === "unavailable" ? null : model) };
  if (model === "unavailable") return (
    <p className="rr-g-second" role="status">
      {shared.refused ? `${RELEASE_CHANGED_NOTICE} ` : null}
      Couldn’t check for updates. <Link className="rr-g-inline" href="/settings/data-source-updates">Data source updates</Link>
    </p>
  );
  return model || shared.refused ? <SourceUpdateSection {...shared} model={model} /> : null;
}

function SourceUpdateSection({
  displayName,
  mayFix,
  model,
  onRefused,
  refused,
}: Shared & { model: SourceUpdateModel | null }) {
  const { language } = usePersonDate();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [updatedOffer, setUpdatedOffer] = useState<{ connectorKey: string; targetDigest: string } | null>(null);
  const updated = model !== null && updatedOffer?.connectorKey === model.connectorKey && updatedOffer.targetDigest === model.targetDigest;
  // Until the page shows a different, confirmed release than the refused one, the button would ask for the refused
  // release again, or for one nobody has confirmed: it waits.
  const awaitingCurrentOffer = model !== null && refused !== null && (model === refused.offer || !model.confirmed);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pdpp-body text-muted-foreground">
      <div className="min-w-0 flex-auto">
        <p>
          {refused ? <span role="status">{RELEASE_CHANGED_NOTICE} </span> : null}
          {model === null ? null : awaitingCurrentOffer ? <>{waitingSentence(model, refused)}{refused?.offer === model ? null : <> <TryAgain /></>}</> : offerSentence(model, displayName, mayFix, refused !== null && refused.digest !== model.targetDigest)}
        </p>
        {model?.accountsIncomplete && !awaitingCurrentOffer ? (
          <p className="mt-1">This may also update other accounts for {displayName}.</p>
        ) : model && model.otherSources.length > 0 && !awaitingCurrentOffer ? (
          <p className="mt-1">It also updates {joinList(model.otherSources, language)}.</p>
        ) : null}
      </div>
      {model ? <div className="flex flex-col items-start gap-2">
        <Button tone="outlined"
          aria-label={`Update ${displayName}`}
          disabled={pending || awaitingCurrentOffer || updated}
          onClick={() => {
            if (pending || awaitingCurrentOffer || updated) return;
            setError(null);
            onRefused(null);
            setUpdatedOffer(null);
            startTransition(async () => {
              const result = await updateConnectorAction(model.connectorKey, model.targetDigest);
              if (!result.ok) {
                if (result.reason === "release_changed") {
                  onRefused({ digest: model.targetDigest, offer: model });
                  router.refresh();
                  return;
                }
                setError(result.message);
                return;
              }
              setUpdatedOffer({ connectorKey: model.connectorKey, targetDigest: model.targetDigest });
              router.refresh();
            });
          }}
          type="button"
        >
          {pending ? "Updating…" : mayFix && !model.held ? `Update ${displayName}` : HELD_UPDATE_BUTTON}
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
      </div> : null}
    </div>
  );
}

/** What the page says while the button waits after a refusal. */
function waitingSentence(model: SourceUpdateModel, refused: Refused): string {
  return refused?.offer === model
    ? "Checking for the current update…"
    : "DataConnect could not confirm the current update yet.";
}

/**
 * The words of an offer. This page says no version numbers (the words contract keeps them to Settings), so the
 * release is told apart by what the person has already seen: after a refusal the offer that follows is "newer".
 */
function offerSentence(model: SourceUpdateModel, displayName: string, mayFix: boolean, afterRefusal: boolean): string {
  if (!model.confirmed) {
    const reason = model.held ? `${heldUpdateSentence(displayName, model.held)} ` : "";
    return `${reason}DataConnect could not confirm the newest update for ${displayName}.${mayFix ? " The last list it saw has one that may fix this." : " The last list it saw has one."} It checks again before updating, and stops if a different one is now current.`;
  }
  if (model.held) return heldUpdateSentence(displayName, model.held);
  if (model.blocked) return UPDATE_NEEDS_REVIEW;
  const noun = afterRefusal ? "A newer update" : "An update";
  const ready = mayFix ? `${noun} for ${displayName} is available and may fix this.` : `${noun} for ${displayName} is ready.`;
  return model.automatic ? `${ready} It installs by itself. You can also update now.` : ready;
}

/** Shown beside the offer after the server refused the release this page showed. */
const RELEASE_CHANGED_NOTICE = "The update changed after this page loaded. Nothing was updated.";
