// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords } from "@pdpp/display/plain-words";
import { isInventoryOnlyStream, type OwnerStreamDeclaration } from "@/app/(console)/lib/source-record-label.ts";
import type { ConsentScreenModel, ConsentSourceModel } from "./consent-screen-model.ts";

type ManifestPresentation = {
  readonly connector_id: string;
  readonly connector_key?: string | null;
  readonly source?: { readonly id?: string } | null;
  readonly streams?: readonly OwnerStreamDeclaration[];
};

/** Only a uniquely identified manifest can fold a technical list. No scope entry is removed. */
export function withConsentStreamPresentation(model: ConsentScreenModel, manifests: readonly ManifestPresentation[]): ConsentScreenModel {
  return {
    ...model,
    sources: model.sources.map(source => {
      if (!source.connectorId) return source;
      const matches = manifests.filter(manifest => manifest.connector_id === source.connectorId ||
        manifest.connector_key === source.connectorId || manifest.source?.id === source.connectorId);
      if (matches.length !== 1) return source;
      const streams = matches[0]?.streams;
      return {
        ...source,
        streams: source.streams.map(stream => {
          const declaration = streams?.find(candidate => candidate.name === stream.name);
          return isInventoryOnlyStream(declaration)
            ? { ...stream, inventoryOnly: true, label: declaration?.display?.label?.trim() || stream.label }
            : stream;
        }),
      };
    }),
  };
}

/** A single disclosure after the ordinary lists; source identity stays attached to every item. */
export function technicalLists(sources: readonly ConsentSourceModel[]) {
  return sources.flatMap(source => source.streams.filter(stream => stream.inventoryOnly).map(stream => ({ source, stream })));
}

/**
 * The one rule for every bulk action (source tick, Select all, Clear, Enter on a source). Ticking reaches the
 * ordinary lists only, so no bulk action opts a person into a technical list; that takes its own checkbox.
 * Unticking and Clear take everything back, so a person who clears is never left with a list still chosen
 * out of sight in the fold.
 */
export function withBulkChoice(source: ConsentSourceModel, checked: boolean, current: Readonly<Record<string, boolean>> = {}): Record<string, boolean> {
  return Object.fromEntries(source.streams.map(stream => [stream.name, checked ? (stream.inventoryOnly ? Boolean(current[stream.name]) : true) : false]));
}

/** What a source tick stands for: every ordinary list is chosen (a source of only technical lists has none to tick). */
export function ordinaryListsChosen(source: ConsentSourceModel, current: Readonly<Record<string, boolean>> = {}): boolean {
  const ordinary = source.streams.filter(stream => !stream.inventoryOnly);
  return ordinary.length > 0 && ordinary.every(stream => current[stream.name]);
}

export function technicalListLabel(count: number, language = "en-US"): string {
  return countWords(count, { one: "technical list", other: "technical lists" }, language);
}
