// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { connectionAccountLabels } from "@pdpp/display";
import { isRecoveredFragmentBinding } from "./recovered-fragment.ts";
import { staticSecretVerifiedIdentityFromBinding } from "./static-secret-identity.ts";

export interface AccountBinding {
  readonly connectorInstanceId?: string | null;
  readonly createdAt?: string | null;
  readonly sourceBinding?: unknown;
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
