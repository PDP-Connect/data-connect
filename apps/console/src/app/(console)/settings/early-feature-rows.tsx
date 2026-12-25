"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useState, useTransition } from "react";
import { Row, RowGroup } from "../components/row.tsx";
import { Switch } from "../components/switch.tsx";
import { DEVELOPMENT_SOURCES_SWITCH, DEVICE_SOURCES_SWITCH, EARLY_FEATURE_KEYS, type EarlyFeature, type EarlyFeatureFlags } from "../lib/early-feature-flags.ts";
import { saveEarlyFeatureAction } from "./early-feature-actions.ts";

const COPY = {
  chat: { title: "Chat", uses: "Ask questions about the records you have copied.", limits: "Chat can miss context or give the wrong answer." },
  developmentSources: { title: DEVELOPMENT_SOURCES_SWITCH.label, uses: "Try additional sources from Add a data source.", limits: "Their setup or sync may stop working." },
  claudeDesktop: {
    title: "Claude app on this computer",
    uses: "Connect Claude without remote access. This adds it to Connect an app. You need the DataConnect app.",
    limits: "This way is not yet proven in the real Claude app. Turning it off does not stop an extension you already installed: it keeps its access, and it can ask for new access.",
  },
  deviceSources: { title: DEVICE_SOURCES_SWITCH.label, uses: "Copy data from a phone or computer this server cannot reach.", limits: "Setting one up still means typing commands." },
} satisfies Record<EarlyFeature, { title: string; uses: string; limits: string }>;

export function EarlyFeatureRows({ canManage, saved }: { canManage: boolean; saved: EarlyFeatureFlags | null }) {
  // The switches show what this page last saved, otherwise what the server sent.
  const [savedHere, setFlags] = useState<EarlyFeatureFlags | null>(null);
  const flags = savedHere ?? saved;
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  function change(feature: EarlyFeature, enabled: boolean) {
    if (!canManage || pending) return;
    setError(null);
    startTransition(async () => {
      const result = await saveEarlyFeatureAction(feature, enabled);
      if (result.ok) setFlags(result.flags);
      else setError(result.message);
    });
  }
  return <RowGroup id="early-features" label="Early features"
    note={canManage ? "Turning a feature off hides it. It does not delete anything." : "Only a server admin can change these settings. Turning a feature off does not delete anything."}>
    {EARLY_FEATURE_KEYS.map(feature => {
      const item = COPY[feature];
      return <Row id={feature === "developmentSources" ? DEVELOPMENT_SOURCES_SWITCH.id : feature === "deviceSources" ? DEVICE_SOURCES_SWITCH.id : undefined} key={feature} name={item.title} second={`${item.uses} ${item.limits}`} control={
        !flags ? "Could not check" : canManage
          ? <Switch checked={flags[feature]} disabled={pending} label={item.title} onChange={enabled => change(feature, enabled)} />
          : flags[feature] ? "On" : "Off"
      } />;
    })}
    {error ? <p role="alert">{error}</p> : null}
  </RowGroup>;
}
