// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Collection Profile 3.3.9, data-connectors 8df6405e4adaecba5e70e32493d31856286d57d6:
// "Before spawn, a runtime negotiates every binding instance the manifest
// declares and produces an effective-authority record. The record states what
// the runtime actually resolved, not what the manifest asked for". The section
// says "The exact member names of the record are not decided", so the member
// names below are this runtime's own and versioned by `schema_version`.
//
// What this runtime can truthfully say, and therefore all this record says:
//   - A required instance it cannot supply never reaches this module:
//     `planBindingPlacement` refuses it. That refusal is not the 3.3.9
//     placement rule (refuse a channel whose coverage is not `enforced` unless
//     an explicit policy authorizes it). This runtime still places connectors
//     whose access nothing limits or watches; this record only states that.
//   - A placed instance is a handle with no limit applied by this runtime. The
//     runtime neither blocks nor observes what that handle reaches, so its
//     coverage is `not_observable` (3.3.10), which is not a limit and is
//     never presented as one.
//   - No policy authorizes weaker coverage on this runtime, so
//     `policy_exceptions` is empty. The record never invents an authorization.
//   - The connector is an ordinary child of the runtime's own OS user. That
//     ambient access is stated, as 3.3.9 asks "when the runtime can state it".

import type { BindingInstance, BindingPlacement } from "./binding-declarations.ts";

export type AuthorityInstance =
  | {
      readonly coverage: "not_observable";
      readonly interface: string | null;
      readonly kind: string;
      readonly lifecycle: "granted";
      readonly required: boolean;
    }
  | {
      readonly interface: string | null;
      readonly kind: string;
      readonly lifecycle: "optional_not_granted";
      readonly reason: string;
      readonly required: false;
    };

export interface EffectiveAuthorityRecord {
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly instances: Readonly<Record<string, AuthorityInstance>>;
  readonly mechanism: { readonly name: "node-child-process"; readonly version: string };
  /** Always empty: this runtime has no policy source that authorizes weaker coverage. */
  readonly policy_exceptions: readonly never[];
  readonly recorded_at: string;
  readonly remaining_ambient_access: readonly string[];
  readonly run_id: string;
  readonly schema_version: 1;
}

function identity(instance: BindingInstance) {
  return { interface: instance.interface ?? null, kind: instance.kind };
}

export function buildEffectiveAuthorityRecord(input: {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly plan: BindingPlacement;
  readonly runId: string;
}): EffectiveAuthorityRecord {
  const instances: Record<string, AuthorityInstance> = {};
  for (const instance of input.plan.placed) {
    instances[instance.key] = {
      coverage: "not_observable",
      ...identity(instance),
      lifecycle: "granted",
      required: instance.required,
    };
  }
  for (const { instance, reason } of input.plan.omitted) {
    instances[instance.key] = { ...identity(instance), lifecycle: "optional_not_granted", reason, required: false };
  }
  return {
    connector_id: input.connectorId,
    connector_instance_id: input.connectorInstanceId,
    instances,
    mechanism: { name: "node-child-process", version: process.versions.node },
    policy_exceptions: [],
    recorded_at: new Date().toISOString(),
    remaining_ambient_access: ["host_network", "host_filesystem", "child_processes"],
    run_id: input.runId,
    schema_version: 1,
  };
}
