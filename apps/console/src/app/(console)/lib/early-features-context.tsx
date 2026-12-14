"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createContext, type ReactNode, useContext } from "react";
import { EARLY_FEATURES_OFF, type EarlyFeatureFlags } from "./early-feature-flags.ts";

const EarlyFeaturesContext = createContext(EARLY_FEATURES_OFF);

export function EarlyFeaturesProvider({ flags, children }: { flags: EarlyFeatureFlags; children: ReactNode }) {
  return <EarlyFeaturesContext.Provider value={flags}>{children}</EarlyFeaturesContext.Provider>;
}

export function useDevelopmentSources(): boolean {
  return useContext(EarlyFeaturesContext).developmentSources;
}

export function useDeviceSources(): boolean {
  return useContext(EarlyFeaturesContext).deviceSources;
}
