// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useEffectEvent, useState } from "react";
import type { BucketSeries } from "@pdpp/operator-ui/explore/over-time-chart";
import { Button } from "../components/button.tsx";

const CHART_SLOW_DEADLINE_MS = 8_000;
type Result = { ok: true; series: BucketSeries | null } | { ok: false };
type Band = { key: string; status: "slow" | "error" } | { key: string; status: "loaded"; series: BucketSeries | null };

export function useChartLoadState<Request>(key: string | null, request: Request | null, load: (request: Request) => Promise<Result>) {
  // The key, not request object identity, determines when to reload.
  const readRequest = useEffectEvent(() => request);
  const [band, setBand] = useState<Band | null>(null);
  const [retryToken, setRetryToken] = useState({});
  // Each new load starts from nothing, in the render that sees it, so what an earlier load left is never drawn for it.
  const [startedFor, setStartedFor] = useState({ key, load, retryToken });
  if (startedFor.key !== key || startedFor.load !== load || startedFor.retryToken !== retryToken) {
    setStartedFor({ key, load, retryToken });
    setBand(null);
  }
  useEffect(() => {
    const currentRequest = readRequest();
    if (key === null || currentRequest === null) return;
    let cancelled = false;
    const timer = setTimeout(() => setBand({ key, status: "slow" }), CHART_SLOW_DEADLINE_MS);
    load(currentRequest).then((result) => {
      if (!cancelled) setBand(result.ok ? { key, status: "loaded", series: result.series } : { key, status: "error" });
    }).catch(() => {
      if (!cancelled) setBand({ key, status: "error" });
    }).finally(() => clearTimeout(timer));
    return () => { cancelled = true; clearTimeout(timer); };
  }, [key, retryToken, load]);
  const retry = () => { setBand(null); setRetryToken({}); };
  if (key === null) return { status: "idle" as const, retry };
  if (!band || band.key !== key) return { status: "pending" as const, retry };
  return { ...band, retry };
}

export function ChartLoadNotice({ status, retry }: { status: "idle" | "pending" | "slow" | "error" | "loaded"; retry: () => void }) {
  if (status === "slow") return <p role="status">The chart is taking longer than expected.</p>;
  if (status === "error") return <div role="alert"><p>The chart could not be loaded.</p><Button type="button" tone="outlined" onClick={retry}>Try again</Button></div>;
  return null;
}
