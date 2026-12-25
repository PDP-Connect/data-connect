// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one rule for what a connector's manifest may take from this server: a variable of its environment, or app
 * settings that the owner saved.
 *
 * A manifest chooses its own names, so a name proves nothing. A variable is given only to the connector that
 * `connector-environment-owners.ts` lists for it, and only while its sign-in goes to the listed addresses. Saved app
 * settings are given only to a sign-in at the addresses they were saved for. Everything else reads as "not set", and
 * the owner enters the values in Settings.
 */
import { createHash } from "node:crypto";

import {
  LOCAL_PATH_ENVIRONMENT_OWNERS,
  SERVER_SETTINGS_GROUPS,
  SIGN_IN_ENVIRONMENT_OWNERS,
} from "./connector-environment-owners.ts";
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

/** `envName` when this manifest's connector may read it for the setting `logicalKey`, else null. */
export function permittedSignInVariable(manifest: unknown, logicalKey: string, envName: string | null): string | null {
  if (!envName) {
    return null;
  }
  const key = canonicalConnectorKeyFromManifest(manifest);
  const addresses = signInAddresses(manifest);
  const listed = SIGN_IN_ENVIRONMENT_OWNERS.some(
    (owner) =>
      owner.connectorKey === key &&
      sameSignInAddresses(owner, addresses) &&
      Object.hasOwn(owner.settings, logicalKey) &&
      owner.settings[logicalKey] === envName
  );
  return listed ? envName : null;
}

/** Whether this connector may read `envName` as the place of its local files or helper program. */
export function permittedLocalPathVariable(connectorKey: string | null | undefined, envName: string): boolean {
  return (
    typeof connectorKey === "string" &&
    Object.hasOwn(LOCAL_PATH_ENVIRONMENT_OWNERS, connectorKey) &&
    (LOCAL_PATH_ENVIRONMENT_OWNERS[connectorKey] ?? []).includes(envName)
  );
}

function listedGroupAddresses(identityGroup: string): SignInAddresses | null {
  return SIGN_IN_ENVIRONMENT_OWNERS.find((owner) => owner.identityGroup === identityGroup) ?? null;
}

/** The group's saved settings can never be this manifest's: they are the server's, or a listed sign-in's elsewhere. */
export function settingsGroupIsForeign(identityGroup: string, addresses: SignInAddresses | null): boolean {
  if (SERVER_SETTINGS_GROUPS.includes(identityGroup)) {
    return true;
  }
  const listed = listedGroupAddresses(identityGroup);
  return listed !== null && !sameSignInAddresses(listed, addresses);
}

/** What the owner reads when a connector asks for settings that belong to something else. */
export const FOREIGN_SETTINGS_MESSAGE =
  "This connector asks for app settings that belong to a different sign-in, so it cannot use them. Remove it, or install the version from the catalog.";

/**
 * The entry in a saved group that says which sign-in its values were entered for: the two addresses, and the names
 * saved for them. A value whose name is not in it was entered for another sign-in and is never read. Listed groups
 * need no entry, because the list already binds them to their addresses.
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
  if (settingsGroupIsForeign(identityGroup, addresses)) {
    return new Map();
  }
  if (listedGroupAddresses(identityGroup)) {
    return new Map([...saved].filter(([key]) => key !== SETTINGS_BINDING_KEY));
  }
  const binding = readBinding(saved);
  if (!(binding && sameSignInAddresses(binding.addresses, addresses))) {
    return new Map();
  }
  return new Map([...saved].filter(([key]) => key !== SETTINGS_BINDING_KEY && binding.keys.includes(key)));
}

/** The values to save for a sign-in at `addresses`, with the entry that binds them to it where the group needs one. */
export function settingsToSave(
  identityGroup: string,
  addresses: SignInAddresses,
  saved: ReadonlyMap<string, string>,
  values: Readonly<Record<string, string>>
): Record<string, string> {
  if (listedGroupAddresses(identityGroup)) {
    return { ...values };
  }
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

/** True when the manifest asks for app settings that belong to the server or to a listed sign-in elsewhere. */
export function asksForForeignSettings(manifest: unknown): boolean {
  const declared = authOf(manifest).deployment_config;
  return (
    Array.isArray(declared) &&
    declared.length > 0 &&
    settingsGroupIsForeign(appSettingsGroup(manifest), signInAddresses(manifest))
  );
}
