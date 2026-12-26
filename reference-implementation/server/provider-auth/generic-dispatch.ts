// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Manifest-driven `ProviderAuthExchanger` (the route-facing interface
 * `ref-provider-auth.ts` calls) that dispatches every connector to its
 * connector-owned `ProviderAuthAdapter` (`provider-auth-adapter.ts`), keyed
 * by the manifest's `capabilities.auth.exchanger_kind`. This module names no
 * provider anywhere in its own source: the manifest supplies the adapter
 * kind, the URLs, the scopes, and the deployment-config keys; the adapter
 * supplies the provider-specific exchange/inventory/token-shaping logic.
 *
 * Replaces the per-provider exchangers this reference used to hardcode
 * (google-data-portability.ts, google-oauth-account.ts) — adding a new
 * OAuth-based connector no longer requires an RI code change, only a
 * manifest declaration and (if its token exchange needs provider-specific
 * shaping) a connector-owned adapter module.
 */

import type { ProviderAuthAdapter, ProviderAuthManifestLike } from "../polyfill-connectors-runtime.ts";
import { resolveProviderAuthAdapter } from "../provider-auth-adapter-loader.ts";
import type {
  ProviderAccount,
  ProviderAuthExchanger,
  ProviderAuthTokens,
  ProviderSignInRelease,
} from "../routes/ref-provider-auth.ts";

export class GenericProviderAuthDispatchError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "GenericProviderAuthDispatchError";
    this.code = code;
    this.status = status;
  }
}

interface GenericProviderAuthDispatchOptions {
  readonly credentialStoreFactory: () => {
    capture: (args: {
      connectorInstanceId: string;
      credentialKind: "secret_bundle";
      now: string;
      ownerSubjectId: string;
      secret: string;
    }) => Promise<unknown> | unknown;
  };
}

/** The release's manifest, in the adapter's shape. Every stage reads the release the route passes in. */
function releaseManifest(release: ProviderSignInRelease): ProviderAuthManifestLike {
  return release.manifest as ProviderAuthManifestLike;
}

function settingName(entry: unknown): string {
  const { key, logical_key: logicalKey } =
    typeof entry === "string" ? { key: entry, logical_key: null } : ((entry ?? {}) as { key?: unknown; logical_key?: unknown });
  const name = typeof logicalKey === "string" && logicalKey.trim() ? logicalKey : key;
  return typeof name === "string" ? name.trim() : "";
}

/**
 * The manifest for the two stages that use the app's settings. An adapter reads the first entry as the client ID and
 * the second as the client secret, so the settings of those names are put there, and each entry keeps only its name.
 * A connector that does not name both is refused.
 */
function withNamedSettings(manifest: ProviderAuthManifestLike, connectorId: string): ProviderAuthManifestLike {
  const auth = manifest.capabilities?.auth;
  const names = new Set((Array.isArray(auth?.deployment_config) ? auth.deployment_config : []).map(settingName));
  if (!(names.has("client_id") && names.has("client_secret"))) {
    throw new GenericProviderAuthDispatchError(
      "provider_auth_settings_unnamed",
      `Connector '${connectorId}' does not say which of its app settings is the client ID and which is the client secret, so it cannot sign in. Install a newer version from the catalog.`,
      409
    );
  }
  const ordered = [...new Set(["client_id", "client_secret", ...names])].filter(Boolean);
  return {
    ...manifest,
    capabilities: {
      ...manifest.capabilities,
      auth: { ...auth, deployment_config: ordered.map((name) => ({ logical_key: name })) },
    },
  } as ProviderAuthManifestLike;
}

async function requireAdapter(manifest: ProviderAuthManifestLike, connectorId: string): Promise<ProviderAuthAdapter> {
  const kind = manifest.capabilities?.auth?.exchanger_kind;
  if (typeof kind !== "string" || !kind.trim()) {
    throw new GenericProviderAuthDispatchError(
      "provider_auth_exchanger_kind_missing",
      `Connector '${connectorId}' manifest does not declare capabilities.auth.exchanger_kind.`,
      500
    );
  }
  const adapter = await resolveProviderAuthAdapter(kind.trim());
  if (!adapter) {
    throw new GenericProviderAuthDispatchError(
      "provider_auth_exchanger_kind_unregistered",
      `No provider-auth adapter is registered for exchanger_kind '${kind.trim()}' (connector '${connectorId}').`,
      500
    );
  }
  return adapter;
}

function secretBundleFromFields(fields: Readonly<Record<string, string>>): string {
  return JSON.stringify(fields);
}

/**
 * Recovers the adapter's `persistenceContext` from the account's own
 * `sourceBinding` — the same non-secret object `runInventoryOrTest` returned
 * on `ProviderAccount.sourceBinding`, round-tripped back to this call by
 * `ref-provider-auth.ts` within the SAME request. No module-scope map, no
 * value keyed by a raw access token: the object is passed directly through
 * ordinary call args for exactly one initiate->callback flow, and nothing
 * here retains it past this one call returning.
 */
function persistenceContextFromSourceBinding(
  sourceBinding: Record<string, unknown> | null | undefined
): Readonly<Record<string, unknown>> | undefined {
  return sourceBinding && typeof sourceBinding === "object" ? sourceBinding : undefined;
}

/**
 * Builds one `ProviderAuthExchanger` that dispatches every connector to its
 * manifest-declared adapter. It reads no manifest or app setting of its own: each call carries the sign-in's
 * `ProviderSignInRelease`, so every stage of one sign-in uses the same release and settings. A single instance is shared by every connector
 * `ref-provider-auth.ts` routes to — the adapter lookup happens per-call,
 * keyed by the connector's own manifest, so no per-connector construction is
 * needed the way the retired per-provider exchangers required. Holds no
 * per-flow state of its own: `runInventoryOrTest` and `storeTokens` are
 * always called for the same account within one `/_ref/provider-auth/callback`
 * request, and the only value that needs to cross that gap
 * (`persistenceContext`) travels through `ProviderAccount.sourceBinding`,
 * which the route already threads back on `storeTokens`'s call args.
 */
export function createGenericProviderAuthDispatch({
  credentialStoreFactory,
}: GenericProviderAuthDispatchOptions): ProviderAuthExchanger {
  return {
    async exchangeCode({ code, connectorId, redirectUri, release, state }): Promise<ProviderAuthTokens | null> {
      const manifest = releaseManifest(release);
      const adapter = await requireAdapter(manifest, connectorId);
      const { deploymentConfigResolver } = release;
      return adapter.exchangeCode({
        code,
        deploymentConfigResolver,
        manifest: withNamedSettings(manifest, connectorId),
        redirectUri,
        state,
      });
    },

    async initiateAuthorization({ connectorId, redirectUri, release, state }) {
      const manifest = releaseManifest(release);
      const adapter = await requireAdapter(manifest, connectorId);
      const { deploymentConfigResolver } = release;
      return adapter.initiateAuthorization({
        deploymentConfigResolver,
        manifest: withNamedSettings(manifest, connectorId),
        redirectUri,
        state,
      });
    },

    async runInventoryOrTest({ connectorId, release, tokens }): Promise<ProviderAccount[]> {
      const manifest = releaseManifest(release);
      const adapter = await requireAdapter(manifest, connectorId);
      const result = await adapter.runInventoryOrTest({ manifest, tokens });
      // persistenceContext is merged onto each account's own sourceBinding so
      // it round-trips to storeTokens via the route's normal per-account
      // call args — see persistenceContextFromSourceBinding above.
      return result.accounts.map((account) => ({
        ...account,
        sourceBinding: { ...account.sourceBinding, ...result.persistenceContext },
      })) as ProviderAccount[];
    },

    async storeTokens({ connectorId, now, connectorInstanceId, ownerSubjectId, release, sourceBinding, tokens }) {
      const manifest = releaseManifest(release);
      const adapter = await requireAdapter(manifest, connectorId);
      const persistenceContext = persistenceContextFromSourceBinding(sourceBinding);
      const fields = await adapter.storeTokens({
        manifest,
        tokens,
        ...(persistenceContext ? { persistenceContext } : {}),
      });
      await credentialStoreFactory().capture({
        connectorInstanceId,
        credentialKind: "secret_bundle",
        now,
        ownerSubjectId,
        secret: secretBundleFromFields(fields),
      });
    },
  };
}
