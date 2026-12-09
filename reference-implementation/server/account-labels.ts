// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { archivedEntryName, archivedNameDetails, connectionAccountLabels, type ArchivedEntryFacts } from "@pdpp/display";
import { isRecoveredFragmentBinding } from "./recovered-fragment.ts";
import { readArchivedEntryFacts } from "./retained-size-read-model.ts";
import { staticSecretVerifiedIdentityFromBinding } from "./static-secret-identity.ts";

export interface AccountBinding {
  readonly connectorInstanceId?: string | null;
  readonly createdAt?: string | null;
  readonly sourceBinding?: unknown;
}

/**
 * The surviving facts of each archived entry among one service's `bindings` (all of the person's), each with the words
 * that tell it apart where its name stands alone from another archived entry that would read the same. Dates are
 * written in UTC and US English, as the account labels beside them are, so every surface that shows these words agrees.
 */
export async function archivesForConnectionBindings<T extends AccountBinding>(
  serviceName: string,
  bindings: readonly T[],
  labels: ReadonlyMap<string, string>,
  read: (ids: readonly string[]) => Promise<ReadonlyMap<string, ArchivedEntryFacts>> = readArchivedEntryFacts,
  now = Date.now(),
): Promise<Map<string, ArchivedEntryFacts>> {
  const ids = bindings.flatMap(binding =>
    binding.connectorInstanceId && isRecoveredFragmentBinding(binding.sourceBinding) ? [binding.connectorInstanceId] : []);
  if (ids.length === 0) return new Map();
  const facts = await read(ids);
  const unknown = { record_count: null, saved_from: null, saved_until: null };
  const details = archivedNameDetails(
    ids.map(id => ({ facts: facts.get(id), id, name: archivedEntryName(serviceName, labels.get(id)) })),
    { language: "en-US", now, zone: "UTC" },
  );
  return new Map(ids.map(id => [id, { ...(facts.get(id) ?? unknown), name_detail: details.get(id) ?? null }]));
}

export function labelsForConnectionBindings<T extends AccountBinding>(
  service: string,
  serviceName: string,
  bindings: readonly T[],
  project: (binding: T) => { display_name?: string | null; connection_id?: string | null } | null,
): Map<string, string> {
  return connectionAccountLabels(bindings.flatMap(binding => {
    const projected = project(binding);
    const id = projected?.connection_id || binding.connectorInstanceId;
    return id ? [{
      accountIdentity: staticSecretVerifiedIdentityFromBinding(binding.sourceBinding),
      addedAt: binding.createdAt,
      displayName: projected?.display_name,
      id,
      service,
      serviceName,
      archived: isRecoveredFragmentBinding(binding.sourceBinding),
    }] : [];
  }));
}
