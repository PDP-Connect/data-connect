// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Canonical `as.polyfill.connector.register` operation.
 *
 * Owns the polyfill-only connector-registration semantics for `POST
 * /connectors`: manifest presence + connector identity validation, the
 * call into `registerConnector`, and the success-envelope shape.
 *
 * The host adapter owns Express plumbing, native-mode toggle (route is
 * only mounted when polyfill mode is active), and response writing.
 *
 * Boundary rules (see openspec/changes/complete-reference-operation-refactor):
 * - This module SHALL NOT import Fastify, Express, Next, SQLite, Postgres,
 *   raw SQL handles, server-internal route/auth modules, sandbox modules, or
 *   `process` / `process.env`.
 */

export interface AsPolyfillConnectorRegisterInput {
  readonly manifest: Record<string, unknown> | null | undefined;
}

export interface AsPolyfillConnectorRegisterDependencies {
  /** Returns the accepted manifest stored under a connector key, or null. */
  getConnectorManifest: (
    connectorKey: string
  ) => Promise<Record<string, unknown> | null | undefined> | Record<string, unknown> | null | undefined;
  /** Digest of a stored-form manifest's parsed content; key order is not content. */
  declarationDigest: (storedManifest: Record<string, unknown>) => string;
  /**
   * Digest of the content first accepted under (connector key, version), kept
   * whether or not that version is still current; null when none was recorded.
   */
  getAcceptedDeclarationDigest: (connectorId: string, version: string) => Promise<string | null> | string | null;
  /**
   * Produces the exact representation `registerConnector` persists, and its storage key. `context` carries
   * the declaration already retained for the connector, when there is one.
   */
  normalizeManifestForStorage: (
    manifest: Record<string, unknown>,
    context: { retainedSourceDeclaration?: unknown }
  ) => {
    connectorId: string;
    storedManifest: Record<string, unknown>;
  };
  registerConnector: (manifest: Record<string, unknown>) => Promise<unknown> | unknown;
  /** Throws when the manifest is invalid; an invalid manifest is never equivocation. */
  validateManifest: (manifest: Record<string, unknown>) => void;
}

export interface AsPolyfillConnectorRegisterSuccessOutcome {
  readonly envelope: {
    /** The declaration revision the server now holds under this key: its version and the digest of the content first accepted. */
    readonly accepted_declaration?: { readonly digest: string; readonly version: string };
    readonly connector_id: string;
    readonly connector_key: string;
  };
  readonly outcome: "success";
  readonly status: 201;
}

export interface AsPolyfillConnectorRegisterFailureOutcome {
  readonly errorCode: "invalid_request" | "declaration_equivocation";
  readonly errorMessage: string;
  readonly outcome: "failure";
  readonly status: 400 | 409;
}

export type AsPolyfillConnectorRegisterOutcome =
  | AsPolyfillConnectorRegisterSuccessOutcome
  | AsPolyfillConnectorRegisterFailureOutcome;

async function acceptedManifestFor(
  deps: AsPolyfillConnectorRegisterDependencies,
  connectorId: string
): Promise<Record<string, unknown> | null> {
  try {
    return (await deps.getConnectorManifest(connectorId)) ?? null;
  } catch (error) {
    // A stored manifest that no longer parses holds no accepted content to
    // retain, so it must stay replaceable by a valid registration. Any other
    // read failure (database, I/O) propagates: overwriting content the
    // server could not read would defeat the equivocation guard.
    if ((error as { code?: unknown } | null)?.code === "connector_invalid") {
      return null;
    }
    throw error;
  }
}

function declaresProviderNativeSource(manifest: Record<string, unknown>): boolean {
  const declaration = manifest.source_declaration as { source?: { kind?: unknown } } | null | undefined;
  const source = manifest.source as { kind?: unknown } | null | undefined;
  return declaration?.source?.kind === "provider_native" || source?.kind === "provider_native";
}

export async function executeAsPolyfillConnectorRegister(
  input: AsPolyfillConnectorRegisterInput,
  deps: AsPolyfillConnectorRegisterDependencies
): Promise<AsPolyfillConnectorRegisterOutcome> {
  const { manifest } = input;
  const connectorKey =
    manifest && typeof manifest === "object" && !Array.isArray(manifest)
      ? ((manifest as Record<string, unknown>).connector_key ?? (manifest as Record<string, unknown>).connector_id)
      : undefined;
  if (typeof connectorKey !== "string" || !connectorKey) {
    return {
      errorCode: "invalid_request",
      errorMessage: "Missing connector_key or connector_id",
      outcome: "failure",
      status: 400,
    };
  }
  // PDPP Core §5: an accepted declaration is keyed by source identity and
  // `declaration_version`; different parsed content under that key is
  // equivocation and the previously accepted content is retained. Same
  // content is an idempotent re-registration; a new version is a new key.
  deps.validateManifest(manifest as Record<string, unknown>);
  // PDPP Core §5: a provider_native source.id must be the protected resource this server already accepted. That is the
  // server's own configuration; registering a connector never establishes it.
  if (declaresProviderNativeSource(manifest as Record<string, unknown>)) {
    return {
      errorCode: "invalid_request",
      errorMessage: "A provider_native source is this server's own protected resource and cannot be registered as a connector",
      outcome: "failure",
      status: 400,
    };
  }
  // The candidate is projected under the identity the stored row already holds, exactly as registerConnector
  // does. Without it, a manifest that names no source would be refused on the fresh path.
  const retained = await acceptedManifestFor(deps, connectorKey);
  const { connectorId, storedManifest } = deps.normalizeManifestForStorage(
    manifest as Record<string, unknown>,
    retained?.source_declaration === undefined ? {} : { retainedSourceDeclaration: retained.source_declaration }
  );
  const version = storedManifest.version;
  const incomingDigest = deps.declarationDigest(storedManifest);
  let acceptedDigest: string | null = null;
  if (typeof version === "string" && version) {
    const current = await acceptedManifestFor(deps, connectorId);
    const currentDigest = current && current.version === version ? deps.declarationDigest(current) : null;
    // The current stored manifest is what the server serves: re-registering it
    // is idempotent even if a trusted internal publication has since rewritten
    // it under the same version.
    if (currentDigest !== incomingDigest) {
      // No digest retained for this key means it was accepted before digests
      // were kept: the current manifest is then the only accepted content.
      acceptedDigest = (await deps.getAcceptedDeclarationDigest(connectorId, version)) ?? currentDigest;
    }
  }
  if (acceptedDigest !== null && acceptedDigest !== incomingDigest) {
    return {
      errorCode: "declaration_equivocation",
      errorMessage: `Connector ${connectorId} version ${String(version)} is already registered with different content; register a new version instead`,
      outcome: "failure",
      status: 409,
    };
  }
  const registered = await deps.registerConnector(manifest as Record<string, unknown>);
  const registeredKey = typeof registered === "string" && registered ? registered : connectorKey;
  const retainedDigest = typeof version === "string" && version ? await deps.getAcceptedDeclarationDigest(registeredKey, version) : null;
  return {
    envelope: {
      connector_id: registeredKey,
      connector_key: registeredKey,
      ...(retainedDigest === null ? {} : { accepted_declaration: { digest: retainedDigest, version: version as string } }),
    },
    outcome: "success",
    status: 201,
  };
}
