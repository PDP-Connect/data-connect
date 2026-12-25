// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one rule for the app settings (a client ID, a client secret) that a connector's sign-in may use.
 *
 * They come only from Settings. A manifest chooses its own names, so a name proves nothing: saved settings are given
 * only to a sign-in at the addresses they were saved for. Everything else reads as "not set", and the owner enters
 * the values in Settings. A variable of the server's environment is never one of them; what a connector may read of
 * the environment is the operator's policy (runtime/connector-child-environment.ts).
 */
import { createHash } from "node:crypto";

import { canonicalConnectorKeyFromManifest } from "./connector-key.ts";

/** The two addresses that receive the app's settings during a sign-in. */
export interface SignInAddresses {
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function authOf(manifest: unknown): Record<string, unknown> {
  return record(record(record(manifest).capabilities).auth);
}

export function signInAddresses(manifest: unknown): SignInAddresses | null {
  const auth = authOf(manifest);
  const authorizationUrl = text(auth.authorization_url);
  const tokenUrl = text(auth.token_url);
  return authorizationUrl && tokenUrl ? { authorizationUrl, tokenUrl } : null;
}

export function sameSignInAddresses(left: SignInAddresses | null, right: SignInAddresses | null): boolean {
  return (
    left !== null &&
    right !== null &&
    left.authorizationUrl === right.authorizationUrl &&
    left.tokenUrl === right.tokenUrl
  );
}

/** Where a group's values go, as the Settings page shows it and as a save proves that the owner saw it. */
export interface SignInDestination {
  /** The host that gets the values; the whole origin when it is not reached over https. */
  readonly host: string;
  /** Changes with either address. A save carries the one its form showed. */
  readonly version: string;
}

export function signInDestination(addresses: SignInAddresses | null): SignInDestination | null {
  if (!(addresses && URL.canParse(addresses.tokenUrl))) {
    return null;
  }
  // `host` is the plain form of the name, so letters that only look like another host's are visible.
  const { host, origin, protocol } = new URL(addresses.tokenUrl);
  return {
    host: protocol === "https:" ? host : origin,
    version: createHash("sha256").update(JSON.stringify([addresses.authorizationUrl, addresses.tokenUrl])).digest("base64url"),
  };
}

/** Groups in the settings store that belong to the server itself. No connector reads or writes them. */
const SERVER_SETTINGS_GROUPS: readonly string[] = ["dataconnect-notifications"];

/** The group's saved settings can never be a connector's: they are the server's. */
export function settingsGroupIsForeign(identityGroup: string): boolean {
  return SERVER_SETTINGS_GROUPS.includes(identityGroup);
}

/** What the owner reads when a connector asks for settings that belong to something else. */
export const FOREIGN_SETTINGS_MESSAGE =
  "This connector asks for app settings that belong to a different sign-in, so it cannot use them. Remove it, or install the version from the catalog.";

/**
 * The entry in a saved group that says which sign-in its values were entered for: the two addresses, and the names
 * saved for them. A value whose name is not in it was entered for another sign-in and is never read. A group
 * without the entry was saved before the entry existed, so its values are entered again.
 */
export const SETTINGS_BINDING_KEY = "@sign_in";

function readBinding(saved: ReadonlyMap<string, string>): { addresses: SignInAddresses; keys: readonly string[] } | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = record(JSON.parse(saved.get(SETTINGS_BINDING_KEY) ?? "null"));
  } catch {
    return null;
  }
  const authorizationUrl = text(parsed.authorization_url);
  const tokenUrl = text(parsed.token_url);
  const keys = Array.isArray(parsed.keys) ? parsed.keys.filter((key) => typeof key === "string") : [];
  return authorizationUrl && tokenUrl ? { addresses: { authorizationUrl, tokenUrl }, keys } : null;
}

/** The part of a saved group that a sign-in at `addresses` may use. */
export function usableSavedSettings(
  identityGroup: string,
  addresses: SignInAddresses | null,
  saved: ReadonlyMap<string, string>
): ReadonlyMap<string, string> {
  if (settingsGroupIsForeign(identityGroup)) {
    return new Map();
  }
  const binding = readBinding(saved);
  if (!(binding && sameSignInAddresses(binding.addresses, addresses))) {
    return new Map();
  }
  return new Map([...saved].filter(([key]) => key !== SETTINGS_BINDING_KEY && binding.keys.includes(key)));
}

/** The values to save for a sign-in at `addresses`, with the entry that binds them to it. */
export function settingsToSave(
  identityGroup: string,
  addresses: SignInAddresses,
  saved: ReadonlyMap<string, string>,
  values: Readonly<Record<string, string>>
): Record<string, string> {
  const keys = new Set([...usableSavedSettings(identityGroup, addresses, saved).keys(), ...Object.keys(values)]);
  return {
    ...values,
    [SETTINGS_BINDING_KEY]: JSON.stringify({
      authorization_url: addresses.authorizationUrl,
      keys: [...keys].sort(),
      token_url: addresses.tokenUrl,
    }),
  };
}

/** The group a manifest's app settings are kept under: the one it declares, else its own connector key. */
export function appSettingsGroup(manifest: unknown): string {
  return text(authOf(manifest).provider_identity_group) ?? canonicalConnectorKeyFromManifest(manifest) ?? "";
}

/** True when the manifest asks for app settings that belong to the server. */
export function asksForForeignSettings(manifest: unknown): boolean {
  const declared = authOf(manifest).deployment_config;
  return Array.isArray(declared) && declared.length > 0 && settingsGroupIsForeign(appSettingsGroup(manifest));
}
