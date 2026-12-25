// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const EARLY_FEATURE_KEYS = ["chat", "developmentSources", "deviceSources", "claudeDesktop"] as const;
export type EarlyFeature = typeof EARLY_FEATURE_KEYS[number];
export type EarlyFeatureFlags = Record<EarlyFeature, boolean>;
/** Lists the connectors that are not yet supported, and opens the developer pages. */
export const DEVELOPMENT_SOURCES_SWITCH = {
  id: "early-feature-development-sources",
  label: "Data sources still in development",
} as const;
export const DEVICE_SOURCES_SWITCH = {
  id: "early-feature-device-sources",
  label: "Data sources that copy from your own devices",
} as const;

export const EARLY_FEATURES_OFF: EarlyFeatureFlags = { chat: false, developmentSources: false, deviceSources: false, claudeDesktop: false };

/** Missing or malformed is unavailable, never silently treated as a saved setting. */
export function returnedEarlyFeatures(value: unknown): EarlyFeatureFlags {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Missing early features");
  const data = value as Record<string, unknown>;
  if (!EARLY_FEATURE_KEYS.every(key => typeof data[key] === "boolean")) throw new TypeError("Invalid early features");
  return { chat: data.chat as boolean, developmentSources: data.developmentSources as boolean, deviceSources: data.deviceSources as boolean, claudeDesktop: data.claudeDesktop as boolean };
}
