// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one rule for which values a connector's generic sign-in may read.
 *
 * A stored connector definition declares `capabilities.auth.deployment_config`:
 * the client values its sign-in needs, each optionally read from an
 * environment variable (`env_alias`) and each saved per identity group in the
 * provider-app-config store. A definition is data an owner (or a package)
 * adds, so a value belongs to it only through a shipped connector:
 *
 *  1. Environment variables: a definition may read an env alias only if a
 *     shipped definition declares that same alias and signs in at the same
 *     authorization and token addresses. No other server value is reachable.
 *  2. Saved app values: a saved app belongs to the sign-in addresses it was
 *     registered for. A definition may use an identity group only if it signs
 *     in at the same addresses as the group's shipped definitions (when any
 *     ship) or, failing that, as every other registered definition in the
 *     group (a group nobody else declares is the definition's own).
 *
 * `providerSignInRefusal` is the only function that decides this. Adding or
 * replacing a definition and Connect both call it; `providerSignInEnv` builds
 * the only environment sign-in receives, from the same shipped match.
 */

import { invalidConnectorManifest } from "../connector-manifest-validation.ts";

/** Shape of a stored definition this module reads; everything is optional because stored data is untrusted. */
export interface SignInDefinitionLike {
  readonly capabilities?: { readonly auth?: Record<string, unknown> | null } | null;
  readonly connector_id?: unknown;
  readonly connector_key?: unknown;
}

function trimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function auth(definition: SignInDefinitionLike): Record<string, unknown> | null {
  const value = definition.capabilities?.auth;
  return value && typeof value === "object" ? value : null;
}

/** Environment variable names the definition says its sign-in values come from. */
function declaredEnvNames(definition: SignInDefinitionLike): readonly string[] {
  const declared = auth(definition)?.deployment_config;
  if (!Array.isArray(declared)) {
    return [];
  }
  return declared.flatMap((entry): string[] => {
    if (!entry || typeof entry !== "object") {
      return [];
    }
    const alias = trimmed((entry as Record<string, unknown>).env_alias);
    return alias ? [alias] : [];
  });
}

function declaresSignInValues(definition: SignInDefinitionLike): boolean {
  const declared = auth(definition)?.deployment_config;
  return Array.isArray(declared) && declared.length > 0;
}

function connectorKey(definition: SignInDefinitionLike): string {
  return trimmed(definition.connector_key) ?? trimmed(definition.connector_id) ?? "";
}

/** The group the sign-in adapter reads saved values under: the declared group, else the connector's own key. */
function effectiveGroup(definition: SignInDefinitionLike): string {
  return trimmed(auth(definition)?.provider_identity_group) ?? connectorKey(definition);
}

function signInAddresses(definition: SignInDefinitionLike): string {
  const section = auth(definition);
  return JSON.stringify([trimmed(section?.authorization_url), trimmed(section?.token_url)]);
}

/** The env aliases this definition may read: those declared by shipped definitions that sign in at its addresses. */
export function providerSignInEnvNames(definition: SignInDefinitionLike, shipped: readonly SignInDefinitionLike[]): ReadonlySet<string> {
  const section = auth(definition);
  if (!(trimmed(section?.authorization_url) && trimmed(section?.token_url))) {
    return new Set();
  }
  const own = signInAddresses(definition);
  return new Set(
    shipped.filter((other) => signInAddresses(other) === own).flatMap((other) => declaredEnvNames(other))
  );
}

/** The only environment a definition's sign-in receives: the values of the env aliases it may read, nothing else. */
export function providerSignInEnv(
  source: Readonly<Record<string, string | undefined>>,
  definition: SignInDefinitionLike,
  shipped: readonly SignInDefinitionLike[]
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of providerSignInEnvNames(definition, shipped)) {
    const value = source[name];
    if (typeof value === "string") {
      picked[name] = value;
    }
  }
  return picked;
}

export interface SignInPeers {
  /** Definitions that ship with the app. */
  readonly shipped: readonly SignInDefinitionLike[];
  /** Every definition registered on this server. */
  readonly registered: readonly SignInDefinitionLike[];
}

/**
 * A plain sentence the owner can act on when the definition names a value
 * outside its own sign-in, else null. Pure: sends and reads nothing.
 */
export function providerSignInRefusal(definition: SignInDefinitionLike, peers: SignInPeers): string | null {
  if (!declaresSignInValues(definition)) {
    return null;
  }
  const allowed = providerSignInEnvNames(definition, peers.shipped);
  const outside = declaredEnvNames(definition).find((name) => !allowed.has(name));
  if (outside !== undefined) {
    return `This connector's sign-in asks for the setting "${outside}". A connector's sign-in may read a setting from the server's settings only when a built-in connector uses that setting and signs in at the same addresses. Save the app's values for this connector instead.`;
  }
  const group = effectiveGroup(definition);
  const sharing = (definitions: readonly SignInDefinitionLike[]) =>
    definitions.filter((other) => declaresSignInValues(other) && effectiveGroup(other) === group);
  const shippedInGroup = sharing(peers.shipped);
  const mustMatch = shippedInGroup.length > 0 ? shippedInGroup : sharing(peers.registered);
  const own = signInAddresses(definition);
  if (mustMatch.some((other) => signInAddresses(other) !== own)) {
    return "This connector's sign-in uses a saved app that belongs to a service that signs in at different addresses. Give this connector its own app group, or use the same sign-in addresses.";
  }
  return null;
}

interface SignInRegistry {
  /** Reads every registered definition. */
  readonly loadRegistered: () => Promise<readonly SignInDefinitionLike[]>;
  /** Reads the definitions that ship with the app. */
  readonly loadShipped: () => readonly SignInDefinitionLike[];
}

/** The refusal sentence for a definition judged against this server's registry, or null. Adding, replacing and Connect all call this. */
export async function providerSignInRefusalFromRegistry(
  definition: SignInDefinitionLike,
  registry: SignInRegistry
): Promise<string | null> {
  if (!declaresSignInValues(definition)) {
    return null;
  }
  const key = connectorKey(definition);
  const registered = (await registry.loadRegistered()).filter((other) => connectorKey(other) !== key);
  return providerSignInRefusal(definition, { registered, shipped: registry.loadShipped() });
}

/** Refuses a definition when it is added or replaced. */
export async function assertProviderSignInValues(
  definition: SignInDefinitionLike,
  registry: SignInRegistry
): Promise<void> {
  const refusal = await providerSignInRefusalFromRegistry(definition, registry);
  if (refusal !== null) {
    throw invalidConnectorManifest(refusal, "invalid_request");
  }
}
