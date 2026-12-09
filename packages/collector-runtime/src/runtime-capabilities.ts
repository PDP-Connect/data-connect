// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorProtocolCapability } from "@pdpp/connector-protocol";
import {
  CONNECTOR_PROTOCOL_VERSION,
  isConnectorProtocolCapabilityArray,
  OBSERVATION_CAPABILITY,
  RUN_COVERAGE_V1_CAPABILITY,
  unsupportedRequiredProtocolCapabilities,
} from "@pdpp/connector-protocol";

/**
 * Runtime capability advertisement and pre-spawn placement gate.
 *
 * Connector manifests already declare their `runtime_requirements.bindings`
 * (network, browser, filesystem, local_device, etc). What was missing is
 * the runtime-side half of the contract: a runtime advertises which
 * bindings it can satisfy, and the orchestrator compares the two before
 * spawning the connector.
 *
 * This module is the runtime-side primitive. It does NOT duplicate
 * connector manifest semantics — it only describes what a runtime can
 * provide and how to compare a connector against it.
 *
 * Spec: openspec/changes/introduce-local-collector-runner/design.md
 */
export type RuntimeBindingName = "network" | "browser" | "filesystem" | "local_device";

export interface RuntimeCapabilityProfile {
  /**
   * Features this runtime supplies per binding (Collection Profile 3.3.8). A
   * required binding that declares a feature absent here is not satisfied. A
   * binding with no entry supplies no features.
   */
  readonly bindingFeatures?: ReadonlyMap<RuntimeBindingName, ReadonlySet<string>>;
  /** Bindings this runtime advertises as available. */
  readonly bindings: ReadonlySet<RuntimeBindingName>;
  /** Stable identifier of the runtime. Used in diagnostics. */
  readonly id: string;
  /** Protocol capabilities this runtime advertises as available. */
  readonly protocolCapabilities: ReadonlySet<ConnectorProtocolCapability>;
  /** Connector-protocol version this runtime recognizes. */
  readonly protocolVersion: string;
}

// Features of an unrestricted Node host that drives Playwright. They declare
// what the host can do. They are not independently enforced authority limits.
const NODE_BROWSER_FEATURES: ReadonlySet<string> = new Set([
  "page_navigation",
  "page_script_evaluation",
  "page_content_read",
  "page_condition_wait",
  "page_input",
  "cookie_read",
  "page_response_observation",
  "host_download_capture",
  "host_archive_extraction",
  "host_archive_entry_chunk_read",
  "host_cookie_jar_request",
  "host_http_request",
]);
const NODE_NETWORK_FEATURES: ReadonlySet<string> = new Set(["same_origin_page_fetch", "host_http_request"]);

/**
 * Default capability profile for the provider/control-plane runtime.
 *
 * The provider/control-plane runtime CAN reach the network and read its
 * own filesystem. It CANNOT render a visible browser (headless workloads
 * are allowed via the connector runtime's headless gate but never count
 * as advertising a `browser` binding) and CANNOT see the operator's
 * local devices.
 *
 * If a deployment proves the provider runtime can render a visible
 * browser (e.g. an X11/VNC environment with `PDPP_ALLOW_HEADED_CONTAINER_BROWSER=1`),
 * the deployment can override this profile by passing a different
 * profile to `evaluatePlacement`.
 */
export const PROVIDER_RUNTIME_CAPABILITIES: RuntimeCapabilityProfile = {
  bindingFeatures: new Map<RuntimeBindingName, ReadonlySet<string>>([["network", NODE_NETWORK_FEATURES]]),
  bindings: new Set<RuntimeBindingName>(["network", "filesystem"]),
  id: "provider",
  protocolCapabilities: new Set<ConnectorProtocolCapability>(),
  protocolVersion: "0.0.1",
};

/**
 * Default capability profile for the local collector runtime.
 *
 * A local collector runs on a host the operator owns; it can render a
 * visible browser, reach the network, read the local filesystem, and
 * see local-device-style sources (Codex CLI, Claude Code, iMessage).
 *
 * Does NOT advertise `STREAM_EVIDENCE`: no local-collector connector
 * (`packages/local-collector/src/generated/collector-definitions.generated.ts`)
 * emits it today, and `collector-runner.ts`'s `handleMessage` only validates a
 * `STREAM_EVIDENCE` message and discards it — there is no durable outbox path
 * for it yet. Advertising the capability without a durable delivery path is
 * false advertising. `STREAM_EVIDENCE` is currently emitted only by the Gmail
 * connector on the server/reference runtime (a separate runtime profile in a
 * separate repository). Durable device-side propagation is real future work,
 * deliberately deferred rather than half-built here.
 * Also does NOT advertise `BLOB`: this collector has no durable host blob
 * transport. The runner rejects any BLOB line before it can accept a RECORD.
 * Also does NOT advertise `OBSERVATION`; Collection Profile 0.2.0 requires it
 * even when an individual connector does not emit observations.
 *
 * Advertises `RUN_COVERAGE_V1`: the runner may request store collection
 * evidence in START and commit it in a version 2 terminal run record. The
 * capability is elective, so a run that cannot request evidence still starts
 * without it.
 */
export const COLLECTOR_RUNTIME_CAPABILITIES: RuntimeCapabilityProfile = {
  bindingFeatures: new Map<RuntimeBindingName, ReadonlySet<string>>([
    ["browser", NODE_BROWSER_FEATURES],
    ["network", NODE_NETWORK_FEATURES],
  ]),
  bindings: new Set<RuntimeBindingName>(["network", "browser", "filesystem", "local_device"]),
  id: "collector",
  protocolCapabilities: new Set<ConnectorProtocolCapability>([RUN_COVERAGE_V1_CAPABILITY]),
  protocolVersion: CONNECTOR_PROTOCOL_VERSION,
};

/**
 * The only binding interface version any runtime here implements. A required
 * binding that states another version (`network@999`) is refused instead of
 * placed, because the matcher would otherwise ignore what the connector asked for.
 */
const SUPPORTED_BINDING_INTERFACE_VERSION = 1;
const BINDING_INTERFACE_PATTERN = /^(?<name>[a-z_]+)@(?<version>[1-9][0-9]*)$/u;

interface BindingRequirement {
  readonly features?: readonly string[];
  /** `<kind>@<positive integer>`, as in the connector manifest. Absent means unspecified. */
  readonly interface?: string;
  readonly required: boolean;
}

export interface ConnectorRuntimeRequirements {
  readonly bindings?: Partial<Record<RuntimeBindingName, BindingRequirement>>;
}

/** The version of a well-formed `<name>@<positive integer>` interface, else null. */
function bindingInterfaceVersion(name: string, declared: unknown): number | null {
  if (typeof declared !== "string") {
    return null;
  }
  const match = BINDING_INTERFACE_PATTERN.exec(declared);
  return match && match[1] === name ? Number(match[2]) : null;
}

function interfaceSupported(decl: { interface?: string }, name: string): boolean {
  return (
    decl.interface === undefined ||
    bindingInterfaceVersion(name, decl.interface) === SUPPORTED_BINDING_INTERFACE_VERSION
  );
}

/**
 * A connector-protocol 0.0.2+ definition. `protocol_capabilities` is
 * REQUIRED (even as `[]` for a non-emitter) — this is what makes an invalid
 * definition (one that simply omits the field) impossible to construct at
 * the type level.
 *
 * An earlier revision tried a caller-supplied `protocol_contract_version:
 * "0.0.1"` legacy identity tag as an escape hatch for connectors authored
 * before `protocol_capabilities` existed. It was REMOVED rather than fixed:
 * nothing separated a genuine legacy artifact from a caller merely claiming
 * to be one (the "legacy" branch was detected by KEY presence only, never by
 * any property that couldn't also be forged), so `{ protocol_contract_version:
 * "0.0.1", protocol_capabilities: [...] }` or a value with the tag under a
 * different string could bypass capability declaration entirely. There is no
 * verified artifact identity to hang a real legacy check on, so the bypass is
 * gone: every connector-protocol 0.0.2+ connector (which, with the bypass
 * removed, is now the only kind) must declare its protocol capabilities
 * explicitly, full stop.
 */
export interface ConnectorPlacementInput {
  /** Raw base Collection Profile version from the verified manifest, when present. */
  readonly collectionProfileVersion?: unknown;
  readonly connector_id: string;
  readonly protocol_capabilities: readonly ConnectorProtocolCapability[];
  readonly runtime_requirements?: ConnectorRuntimeRequirements;
}

export type RuntimeCapabilityName = RuntimeBindingName | ConnectorProtocolCapability;

export type PlacementDecision =
  | { readonly kind: "ok"; readonly satisfied: readonly RuntimeBindingName[] }
  | {
      /** A JSON caller supplied binding requirements the matcher cannot read. */
      readonly kind: "malformed_bindings";
      readonly runtime: string;
      readonly connectorId: string;
    }
  | {
      readonly kind: "missing_capability";
      readonly missing: readonly RuntimeCapabilityName[];
      readonly missingCollectionProfileSupport?: "0.2.0";
      /** Features a required binding declares that the runtime does not supply. */
      readonly missingFeatures?: readonly MissingBindingFeatures[];
      /** Interfaces a required binding declares that the runtime does not implement. */
      readonly missingInterfaces?: readonly MissingBindingInterface[];
      readonly runtime: string;
      readonly connectorId: string;
    }
  | {
      /**
       * The input's `protocol_capabilities` is missing or malformed
       * (not an array). `ConnectorPlacementInput` requires this field at
       * the type level, so a well-typed caller cannot produce this; a
       * plain-JS caller (e.g. a value round-tripped through `JSON.parse`)
       * still can, so this runtime guard defends against that, not against
       * a legitimate legacy identity — there is no legacy path anymore.
       * Distinct from `"missing_capability"` because there is no known
       * list of capabilities to diff against the runtime yet — the
       * connector must declare its capabilities first.
       */
      readonly kind: "undeclared_capabilities";
      readonly runtime: string;
      readonly connectorId: string;
    };

export interface MissingBindingInterface {
  readonly binding: RuntimeBindingName;
  readonly interface: string;
}

export interface MissingBindingFeatures {
  readonly binding: RuntimeBindingName;
  readonly features: readonly string[];
}

/** The features a required binding declares that the runtime does not supply. */
function unsuppliedFeatures(
  binding: RuntimeBindingName,
  declared: readonly string[] | undefined,
  runtime: RuntimeCapabilityProfile
): string[] {
  const supplied = runtime.bindingFeatures?.get(binding);
  return (declared ?? []).filter((feature) => !supplied?.has(feature));
}

/**
 * Returns the list of bindings the connector requires that the runtime
 * does NOT advertise, or advertises without a feature the declaration names. Empty array means the connector is eligible to
 * run in this runtime.
 */
export function diffRequiredBindings(
  connector: ConnectorPlacementInput,
  runtime: RuntimeCapabilityProfile
): RuntimeBindingName[] {
  const declared = connector.runtime_requirements?.bindings ?? {};
  const missing: RuntimeBindingName[] = [];
  for (const [name, decl] of Object.entries(declared) as [RuntimeBindingName, BindingRequirement][]) {
    if (
      decl.required &&
      (!runtime.bindings.has(name) ||
        unsuppliedFeatures(name, decl.features, runtime).length > 0 ||
        !interfaceSupported(decl, name))
    ) {
      missing.push(name);
    }
  }
  return missing;
}

/** The unimplemented interface of each required binding the runtime does advertise. */
function diffRequiredBindingInterfaces(
  connector: ConnectorPlacementInput,
  runtime: RuntimeCapabilityProfile
): MissingBindingInterface[] {
  const declared = connector.runtime_requirements?.bindings ?? {};
  const missing: MissingBindingInterface[] = [];
  for (const [binding, decl] of Object.entries(declared) as [RuntimeBindingName, BindingRequirement][]) {
    if (
      decl.required &&
      decl.interface !== undefined &&
      runtime.bindings.has(binding) &&
      !interfaceSupported(decl, binding)
    ) {
      missing.push({ binding, interface: decl.interface });
    }
  }
  return missing;
}

/** The unsupplied features of each required binding the runtime does advertise. */
function diffRequiredBindingFeatures(
  connector: ConnectorPlacementInput,
  runtime: RuntimeCapabilityProfile
): MissingBindingFeatures[] {
  const declared = connector.runtime_requirements?.bindings ?? {};
  const missing: MissingBindingFeatures[] = [];
  for (const [binding, decl] of Object.entries(declared) as [RuntimeBindingName, BindingRequirement][]) {
    const features =
      decl.required && runtime.bindings.has(binding) ? unsuppliedFeatures(binding, decl.features, runtime) : [];
    if (features.length > 0) {
      missing.push({ binding, features });
    }
  }
  return missing;
}

/**
 * Returns the protocol capabilities a connector requires that the runtime
 * does not advertise. A missing capability is a pre-spawn incompatibility.
 * An advisory capability (DETAIL_COVERAGE_KEY_SETS) is never missing: the
 * Collection Profile requires a runtime that does not advertise it to start
 * the connector anyway. In contrast, 0.2.0 requires OBSERVATION support from
 * the runtime even if this connector does not declare it (Section 3.4).
 *
 * `protocol_capabilities` is required by `ConnectorPlacementInput`, so a
 * well-typed caller always has it present. Call `hasMalformedCapabilities`
 * first and route a malformed input to the `"undeclared_capabilities"`
 * decision rather than calling this function.
 */
export function diffRequiredProtocolCapabilities(
  connector: ConnectorPlacementInput,
  runtime: RuntimeCapabilityProfile
): ConnectorProtocolCapability[] {
  const missing = unsupportedRequiredProtocolCapabilities(
    connector.protocol_capabilities,
    runtime.protocolCapabilities
  );
  if (
    connector.collectionProfileVersion === "0.2.0" &&
    !runtime.protocolCapabilities.has(OBSERVATION_CAPABILITY) &&
    !missing.includes(OBSERVATION_CAPABILITY)
  ) {
    return [...missing, OBSERVATION_CAPABILITY];
  }
  return missing;
}

/**
 * True when `connector.protocol_capabilities` is not an array, or is an
 * array containing any member that is not an allowed
 * {@link ConnectorProtocolCapability} value. `ConnectorPlacementInput`
 * requires this field at the type level, so this is unconstructable for
 * well-typed callers; a plain JS caller (or a value that has bypassed the
 * type checker, e.g. via `JSON.parse` producing an object with the field
 * missing, of the wrong shape, or containing a forged/garbage element) can
 * still produce such an object at runtime, so placement must refuse it
 * rather than silently treating it as `[]` or filtering the bad members out
 * — either silent handling is exactly how a forged capability (`"FORGED"`,
 * `null`, `{}`, or a mix of one valid and one invalid entry) would slip past
 * a fail-closed runtime. This is a defense against a non-TypeScript caller
 * sending garbage over JSON, not a "declare your legacy identity" path —
 * there is no legacy path anymore. Delegates to
 * {@link isConnectorProtocolCapabilityArray} — the ONE place the allowed
 * vocabulary is authored — rather than re-deriving its own copy of it.
 */
function hasMalformedCapabilities(connector: ConnectorPlacementInput): boolean {
  return !isConnectorProtocolCapabilityArray(connector.protocol_capabilities);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * True when the requirements a JSON caller supplied cannot be matched: a
 * non-object, a binding that is not an object, a missing or non-boolean
 * `required`, an `interface` that is not `<binding>@<positive integer>`, or
 * `features` that is not a list of unique non-empty strings. Placement refuses
 * them instead of reading a string as a list of characters.
 */
function hasMalformedBindings(requirements: unknown): boolean {
  if (requirements === undefined) {
    return false;
  }
  if (!isObject(requirements)) {
    return true;
  }
  const { bindings } = requirements;
  if (bindings === undefined) {
    return false;
  }
  if (!isObject(bindings)) {
    return true;
  }
  return Object.entries(bindings).some(([bindingName, decl]) => {
    if (!isObject(decl)) {
      return true;
    }
    const { features, interface: iface, required } = decl;
    return (
      typeof required !== "boolean" ||
      (iface !== undefined && bindingInterfaceVersion(bindingName, iface) === null) ||
      (features !== undefined &&
        (!Array.isArray(features) ||
          features.some((feature) => typeof feature !== "string" || feature.trim().length === 0) ||
          new Set(features).size !== features.length))
    );
  });
}

/**
 * Pre-spawn placement decision. Compares connector requirements against
 * runtime capabilities and returns a typed result the orchestrator can
 * branch on.
 */
export function evaluatePlacement(
  connector: ConnectorPlacementInput,
  runtime: RuntimeCapabilityProfile
): PlacementDecision {
  if (hasMalformedCapabilities(connector)) {
    return {
      connectorId: connector.connector_id,
      kind: "undeclared_capabilities",
      runtime: runtime.id,
    };
  }
  if (hasMalformedBindings(connector.runtime_requirements)) {
    return {
      connectorId: connector.connector_id,
      kind: "malformed_bindings",
      runtime: runtime.id,
    };
  }
  const missingBindings = diffRequiredBindings(connector, runtime);
  const missingProtocolCapabilities = diffRequiredProtocolCapabilities(connector, runtime);
  const missing: RuntimeCapabilityName[] = [...missingBindings, ...missingProtocolCapabilities];
  if (missing.length === 0) {
    const declared = connector.runtime_requirements?.bindings ?? {};
    const satisfied = (Object.keys(declared) as RuntimeBindingName[]).filter(
      (name) => declared[name]?.required && runtime.bindings.has(name)
    );
    return { kind: "ok", satisfied };
  }
  const missingFeatures = diffRequiredBindingFeatures(connector, runtime);
  const missingInterfaces = diffRequiredBindingInterfaces(connector, runtime);
  return {
    connectorId: connector.connector_id,
    kind: "missing_capability",
    missing,
    ...(connector.collectionProfileVersion === "0.2.0" && missingProtocolCapabilities.includes(OBSERVATION_CAPABILITY)
      ? { missingCollectionProfileSupport: "0.2.0" as const }
      : {}),
    ...(missingFeatures.length > 0 ? { missingFeatures } : {}),
    ...(missingInterfaces.length > 0 ? { missingInterfaces } : {}),
    runtime: runtime.id,
  };
}

/**
 * Stable error code surfaced when pre-spawn capability gating refuses
 * to run a connector. Mirrored in dashboard error states.
 */
export const RUNTIME_CAPABILITY_MISMATCH_CODE = "runtime_capability_mismatch";

export class RuntimeCapabilityMismatchError extends Error {
  readonly code: typeof RUNTIME_CAPABILITY_MISMATCH_CODE;
  readonly missing: readonly RuntimeCapabilityName[];
  readonly missingFeatures: readonly MissingBindingFeatures[];
  readonly missingInterfaces: readonly MissingBindingInterface[];
  readonly runtime: string;
  readonly connectorId: string;

  constructor(args: {
    connectorId: string;
    runtime: string;
    missing: readonly RuntimeCapabilityName[];
    missingCollectionProfileSupport?: "0.2.0";
    missingFeatures?: readonly MissingBindingFeatures[];
    missingInterfaces?: readonly MissingBindingInterface[];
  }) {
    super(
      `Runtime '${args.runtime}' cannot satisfy connector '${args.connectorId}': missing capabilities [${args.missing.join(", ")}]. ` +
        (args.missingFeatures?.length
          ? `Missing binding features: ${args.missingFeatures.map(({ binding, features }) => `${binding} [${features.join(", ")}]`).join("; ")}. `
          : "") +
        (args.missingInterfaces?.length
          ? `Unimplemented binding interfaces: ${args.missingInterfaces.map(({ interface: iface }) => iface).join(", ")}. `
          : "") +
        (args.missingCollectionProfileSupport
          ? `Collection Profile ${args.missingCollectionProfileSupport} requires runtime support for OBSERVATION.`
          : "Run this connector in a runtime that advertises the required bindings (typically the local collector runtime).")
    );
    this.name = "RuntimeCapabilityMismatchError";
    this.code = RUNTIME_CAPABILITY_MISMATCH_CODE;
    this.missing = args.missing;
    this.missingFeatures = args.missingFeatures ?? [];
    this.missingInterfaces = args.missingInterfaces ?? [];
    this.runtime = args.runtime;
    this.connectorId = args.connectorId;
  }
}

/**
 * Stable error code surfaced when a connector definition's
 * `protocol_capabilities` is missing or malformed. Distinct from
 * {@link RUNTIME_CAPABILITY_MISMATCH_CODE}: this is a connector-authoring
 * defect (the declaration is missing/malformed, not merely incompatible
 * with the runtime), so callers should not present it as "run this on a
 * different runtime" — the connector itself must declare its capabilities
 * (even as `[]`) before it can run anywhere. This is purely a defense
 * against a non-TypeScript caller sending garbage over JSON; there is no
 * legacy contract-version bypass to route through this error instead.
 */
export const RUNTIME_CAPABILITY_UNDECLARED_CODE = "runtime_capability_undeclared";

export class RuntimeCapabilityUndeclaredError extends Error {
  readonly code: typeof RUNTIME_CAPABILITY_UNDECLARED_CODE;
  readonly runtime: string;
  readonly connectorId: string;

  constructor(args: { connectorId: string; runtime: string }) {
    super(
      `Connector '${args.connectorId}' has a missing or malformed 'protocol_capabilities' ` +
        "field (expected an array, even if empty). Every connector-protocol connector " +
        "definition must declare its protocol capabilities explicitly (even as an empty array) " +
        `before it can be placed on runtime '${args.runtime}'. There is no legacy exemption — ` +
        "this is typically caused by a plain-JS or JSON-deserialized caller bypassing the " +
        "TypeScript type checker."
    );
    this.name = "RuntimeCapabilityUndeclaredError";
    this.code = RUNTIME_CAPABILITY_UNDECLARED_CODE;
    this.runtime = args.runtime;
    this.connectorId = args.connectorId;
  }
}

export const RUNTIME_BINDING_INVALID_CODE = "runtime_binding_invalid";

export class RuntimeBindingInvalidError extends Error {
  readonly code = RUNTIME_BINDING_INVALID_CODE;
  readonly runtime: string;
  readonly connectorId: string;

  constructor(args: { connectorId: string; runtime: string }) {
    super(
      `Connector '${args.connectorId}' has malformed 'runtime_requirements.bindings' for runtime '${args.runtime}'. ` +
        "Each binding must be an object with a boolean 'required', an optional " +
        "'interface' of the form '<binding>@<positive integer>' and an optional " +
        "'features' array of unique non-empty strings."
    );
    this.name = "RuntimeBindingInvalidError";
    this.runtime = args.runtime;
    this.connectorId = args.connectorId;
  }
}

/**
 * Convenience: throw a typed mismatch error if placement is not ok.
 * Returns the satisfied bindings on success so callers can record them
 * in run diagnostics.
 */
export function assertPlacementOrThrow(
  connector: ConnectorPlacementInput,
  runtime: RuntimeCapabilityProfile
): readonly RuntimeBindingName[] {
  const decision = evaluatePlacement(connector, runtime);
  if (decision.kind === "ok") {
    return decision.satisfied;
  }
  if (decision.kind === "malformed_bindings") {
    throw new RuntimeBindingInvalidError({
      connectorId: decision.connectorId,
      runtime: decision.runtime,
    });
  }
  if (decision.kind === "undeclared_capabilities") {
    throw new RuntimeCapabilityUndeclaredError({
      connectorId: decision.connectorId,
      runtime: decision.runtime,
    });
  }
  throw new RuntimeCapabilityMismatchError({
    connectorId: decision.connectorId,
    missing: decision.missing,
    ...(decision.missingCollectionProfileSupport
      ? { missingCollectionProfileSupport: decision.missingCollectionProfileSupport }
      : {}),
    ...(decision.missingFeatures ? { missingFeatures: decision.missingFeatures } : {}),
    ...(decision.missingInterfaces ? { missingInterfaces: decision.missingInterfaces } : {}),
    runtime: decision.runtime,
  });
}
