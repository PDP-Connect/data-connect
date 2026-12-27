// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { OwnerStreamDeclaration } from "../../lib/source-record-label.ts";
import { isInventoryOnlyStream, sourceRecordLabel, sourceRecordLabelInSentence } from "../../lib/source-record-label.ts";
import { changedSettings, type ConfigRevisionWire, findPendingProposal, KEPT_KINDS_KEY } from "./connection-config-view-model.ts";
import type { DeviceSourceInstance } from "../../lib/ref-client.ts";

export interface KeptKind {
  readonly detail: string | null;
  readonly inSentence: string;
  readonly kept: boolean;
  readonly label: string;
  readonly name: string;
}

type Declaration = OwnerStreamDeclaration & { readonly display?: { readonly detail?: unknown } };

/** The kinds a person can choose from. Lists that only count files on the source hold no data of theirs. */
export function keptKinds(streams: readonly Declaration[], leftOut: readonly string[]): KeptKind[] {
  return streams
    .filter((stream) => !isInventoryOnlyStream(stream))
    .map((stream) => ({
      detail: typeof stream.display?.detail === "string" ? stream.display.detail : null,
      inSentence: sourceRecordLabelInSentence(stream.name, streams),
      kept: !leftOut.includes(stream.name),
      label: sourceRecordLabel(stream.name, streams),
      name: stream.name,
    }));
}

/** The streams a revision leaves out. */
export function leftOutBy(revision: ConfigRevisionWire): string[] {
  const choice = revision.config[KEPT_KINDS_KEY];
  return typeof choice === "object" && choice !== null
    ? Object.entries(choice).filter(([, kept]) => kept === false).map(([name]) => name)
    : [];
}

/** True when a revision changes only which kinds are kept: "What to keep" asks about it, not "Settings". */
export function changesOnlyKeptKinds(revision: ConfigRevisionWire, active: ConfigRevisionWire | null): boolean {
  const changed = changedSettings(revision, active);
  return changed.length === 1 && changed[0] === KEPT_KINDS_KEY;
}

/** The proposal about what to keep that waits for the person's answer, or null. */
export function keptKindsProposal(revisions: readonly ConfigRevisionWire[], active: ConfigRevisionWire | null): ConfigRevisionWire | null {
  const pending = findPendingProposal(revisions, active?.revision);
  return pending && changesOnlyKeptKinds(pending, active) ? pending : null;
}

/** A collector on a person's computer that has checked in and does not say that it obeys the settings of its source. */
export function hasOutdatedCollector(devices: readonly Pick<DeviceSourceInstance, "last_heartbeat_at" | "last_heartbeat_status" | "outbox_diagnostics">[]): boolean {
  return devices.some((device) =>
    device.outbox_diagnostics
      ? device.outbox_diagnostics.follows_settings !== true
      // A check-in without a word on its queue is an older collector's, except "blocked": that one never says more.
      : Boolean(device.last_heartbeat_at) && device.last_heartbeat_status !== "blocked"
  );
}
