"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useState, useTransition } from "react";
import { OpenExternalLink } from "../components/open-external-link.tsx";
import { Row, RowGroup } from "../components/row.tsx";
import { Switch } from "../components/switch.tsx";
import { EARLY_FEATURE_KEYS, type EarlyFeature, type EarlyFeatureFlags } from "../lib/early-feature-flags.ts";
import { saveEarlyFeatureAction } from "./early-feature-actions.ts";

const COPY = {
  chat: { title: "Chat", uses: "Ask questions about the records you have copied.", limits: "Chat can miss context or give the wrong answer." },
  developmentSources: { title: "Data sources still in development", uses: "Try additional sources from Add a data source.", limits: "Their setup or sync may stop working." },
  deviceSources: { title: "Data sources that copy from your own devices", uses: "Copy data from a phone or computer this server cannot reach.", limits: "Setting one up still means typing commands." },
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
      return <Row id={feature === "developmentSources" ? "early-feature-development-sources" : undefined} key={feature} name={item.title} second={<>{item.uses} {item.limits} <OpenExternalLink href="https://github.com/PDP-Connect/data-connect/discussions">Tell us how it went</OpenExternalLink></>} control={
        !flags ? "Could not check" : canManage
          ? <Switch checked={flags[feature]} disabled={pending} label={item.title} onChange={enabled => change(feature, enabled)} />
          : flags[feature] ? "On" : "Off"
      } />;
    })}
    {error ? <p role="alert">{error}</p> : null}
  </RowGroup>;
}
