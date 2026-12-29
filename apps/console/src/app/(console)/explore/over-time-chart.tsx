"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * OverTimeChart — a quiet Grafana-style VOLUME BAND above the feed (design
 * over-time-chart §1/§5). Records per time bucket for the selected source and
 * chart range, from the server aggregate. Brushable
 * (drag a span) + click-a-bar + hover tooltips. The brush writes the ONE
 * canonical `(since, until)` Date object via the same widened `setRange` the
 * Date controls use; the shaded selection overlay is a PURE function of the URL
 * `since`/`until` (so the Date chip, typed operators, and the brush are three
 * views of one object — never a parallel range).
 *
 * Pure math (bucketing, brush↔range round-trip, gating, captions) lives in
 * `./explore-over-time-chart.ts`; this file is presentation + pointer handling.
 */

import { countWords } from "@pdpp/display/plain-words";
import { Button } from "../components/button.tsx";
import { chartPointerIndex } from "./chart-pointer.ts";
import { memo, type PointerEvent, useCallback, useMemo, useRef, useState } from "react";
import {
  type Bucket,
  type BucketSeries,
  barsToRange,
  bucketLabel,
  chartIsBrushable,
  rangeToSelectedBars,
} from "./explore-over-time-chart.ts";
import { useExploreNow } from "./explore-clock.tsx";
import { usePersonDate } from "../history/person-date-context.tsx";
import { dateChipLabel } from "./explore-date.ts";

interface OverTimeChartProps {
  descriptorKind: "complete_chronological" | "relevance_bounded" | "keyword_pageable" | "filtered_exact";
  /** Commit a brushed/clicked span into the ONE canonical (since, until) object. */
  onSelectRange: (range: { since: string; until: string }) => void;
  series: BucketSeries;
  /** Current canonical date filter (URL params). The overlay derives from these. */
  since: string;
  /** The viewer's IANA zone: the zone the bars were counted in, and the one the labels and the brush read. */
  timeZone?: string;
  until: string;
}

/** Local index span [start, end] (inclusive) while dragging, else null. */
interface DragState {
  end: number;
  start: number;
}

export function chartHeading(
  granularity: BucketSeries["granularity"],
  since: string,
  until: string,
  timeZone: string,
  now: number,
  language: string
): string {
  if (!(since || until)) {
    return `Records per ${granularity}, last month`;
  }
  // The window is worded by the date chip's own formatter, so the caption and the chip never disagree.
  return `Records per ${granularity} · ${dateChipLabel(since, until, now, timeZone, language)}`;
}

/**
 * DOMAIN AUTO-FIT: fit the time axis to where the data actually lives. Trims
 * leading/trailing buckets only up to a tiny CUMULATIVE-COUNT threshold (≤0.5% of
 * `total` per edge), so a single degenerate-timestamp outlier (e.g. one record
 * whose null/epoch-0 time defaulted to 1970-01-01) collapses, while a genuine
 * long-tail distribution (early buckets holding a meaningful share) is preserved.
 * DISPLAY-ONLY: the caller's `total` stays the exact reachable count —
 * count==reachability is never touched and no record's count is altered; trimmed
 * records remain reachable via the feed and the unbrushed resting view.
 * Datadog/Grafana fit the axis to the populated range the same way.
 */
function fitBucketDomain(buckets: readonly Bucket[], total: number): readonly Bucket[] {
  const n = buckets.length;
  if (n === 0 || total <= 0) {
    return buckets;
  }
  const edgeBudget = Math.max(1, Math.floor(total * 0.005));
  const advance = (from: number, step: 1 | -1, bound: number): number => {
    let i = from;
    let shed = 0;
    while (i !== bound) {
      const count = buckets[i]?.count ?? 0;
      if (count > edgeBudget || shed + count > edgeBudget) {
        break;
      }
      shed += count;
      i += step;
    }
    return i;
  };
  const lo = advance(0, 1, n - 1);
  const hi = advance(n - 1, -1, lo);
  return lo === 0 && hi === n - 1 ? buckets : buckets.slice(lo, hi + 1);
}

export function OverTimeChart({ series, since, until, descriptorKind, onSelectRange, timeZone = "UTC" }: OverTimeChartProps) {
  const { buckets: rawBuckets, granularity, total, unplaced } = series;
  const brushable = chartIsBrushable(descriptorKind);
  const exploreNow = useExploreNow();
  const { language } = usePersonDate();

  // DOMAIN AUTO-FIT (see `fitBucketDomain`): trim leading/trailing buckets that
  // hold a negligible share so a single degenerate-timestamp outlier can't stretch
  // the axis. DISPLAY-ONLY — `total` (the exact reachable count) is never touched.
  const buckets = useMemo(() => fitBucketDomain(rawBuckets, total), [rawBuckets, total]);

  // The shaded selection is a PURE function of the URL since/until — set the
  // params directly (Date popover / before:/after:) and the overlay matches with
  // no gesture. Indices the canonical range currently covers.
  const selectedIndices = useMemo(() => new Set(rangeToSelectedBars(since, until, buckets, timeZone)), [since, until, buckets, timeZone]);

  const maxCount = useMemo(() => buckets.reduce((m, b) => Math.max(m, b.count), 0), [buckets]);

  // Transient drag span (desktop brush). Null when not dragging.
  const [drag, setDrag] = useState<DragState | null>(null);
  const draggingRef = useRef(false);
  const pointerId = useRef<number | null>(null);
  const pointerDrag = useRef<DragState | null>(null);
  const suppressClick = useRef(false);
  const [hovered, setHovered] = useState<number | null>(null);

  const commitIndices = useCallback(
    (a: number, b: number) => {
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      const span = buckets.slice(lo, hi + 1);
      onSelectRange(barsToRange(span));
    },
    [buckets, onSelectRange]
  );

  const onBarClick = useCallback(
    (i: number) => {
      if (!brushable) {
        return;
      }
      // Toggle-off when this bar is already the SOLE selection (a fast clear);
      // the canonical clear remains the Date chip ×.
      if (selectedIndices.size === 1 && selectedIndices.has(i)) {
        onSelectRange({ since: "", until: "" });
        return;
      }
      commitIndices(i, i);
    },
    [brushable, selectedIndices, commitIndices, onSelectRange]
  );

  const onPointerDown = useCallback((i: number, event: PointerEvent) => {
    if (!brushable || !event.isPrimary || pointerId.current !== null) return;
    const band = event.currentTarget.parentElement;
    band?.setPointerCapture(event.pointerId);
    suppressClick.current = false;
    pointerId.current = event.pointerId;
    draggingRef.current = true;
    pointerDrag.current = { start: i, end: i };
    setDrag(pointerDrag.current);
  }, [brushable]);

  const onPointerEnterBar = useCallback((i: number) => setHovered(i), []);

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== pointerId.current || !pointerDrag.current) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const end = chartPointerIndex(event.clientX, rect.left, rect.width, buckets.length);
    // Inside the same end bar the span has not changed: no new drag object, so no redraw.
    if (end === pointerDrag.current.end) return;
    pointerDrag.current = { ...pointerDrag.current, end };
    setDrag(pointerDrag.current);
  };
  const endPointer = (event: PointerEvent<HTMLDivElement>, cancel: boolean) => {
    if (event.pointerId !== pointerId.current) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    const span = pointerDrag.current;
    suppressClick.current = !cancel;
    if (!cancel && span) {
      if (span.start === span.end) onBarClick(span.start);
      else commitIndices(span.start, span.end);
    }
    pointerId.current = null;
    pointerDrag.current = null;
    draggingRef.current = false;
    setDrag(null);
  };

  // While dragging, the live read-out shows the tentative span.
  const dragSpanLabel = useMemo(() => {
    if (!drag) {
      return null;
    }
    const lo = Math.min(drag.start, drag.end);
    const hi = Math.max(drag.start, drag.end);
    const loB = buckets[lo];
    const hiB = buckets[hi];
    if (!(loB && hiB)) {
      return null;
    }
    return lo === hi
      ? bucketLabel(loB, granularity, timeZone)
      : `${bucketLabel(loB, granularity, timeZone)} – ${bucketLabel(hiB, granularity, timeZone)}`;
  }, [drag, buckets, granularity, timeZone]);

  const enoughBuckets = useMemo(
    () =>
      granularity === "day"
        ? rawBuckets.filter((bucket) => bucket.count > 0).length >= 7
        : buckets.filter((bucket) => bucket.count > 0).length >= 2,
    [granularity, rawBuckets, buckets]
  );

  // The written labels depend only on the series, the zone and the language, never on hover, drag or
  // selection, so a pointer step reuses them instead of writing every date and count again.
  const barLabels = useMemo(
    () =>
      enoughBuckets
        ? buckets.map((bucket) => `${bucketLabel(bucket, granularity, timeZone)} · ${countWords(bucket.count, RECORDS, language)}`)
        : [],
    [enoughBuckets, buckets, granularity, timeZone, language]
  );
  const peakLabel = useMemo(() => countWords(maxCount, RECORDS, language), [maxCount, language]);
  const unplacedLabel = useMemo(() => (unplaced ? countWords(unplaced, RECORDS, language) : null), [unplaced, language]);

  if (!enoughBuckets) {
    return null;
  }

  const dragLo = drag ? Math.min(drag.start, drag.end) : null;
  const dragHi = drag ? Math.max(drag.start, drag.end) : null;
  const heading = chartHeading(granularity, since, until, timeZone, exploreNow, language);

  return (
    <div className="rr-x-chart">
      <div className="rr-x-chart__head">
        <span className="rr-x-chart__caption">{heading}</span>
        <span className="rr-x-chart__total">Peak: {peakLabel}</span>
      </div>
      {unplacedLabel ? (
        // Records whose date could not be read are in no bar: said, not hidden.
        <div className="rr-x-chart__gap">
          {unplacedLabel} without a usable date
        </div>
      ) : null}
      {/* The band groups the bars; each bar is a button (or a static slot when
          not brushable) carrying its day + honest count. The brush overlay is the
          focus+context band — the whole distribution stays visible. */}
      {/* biome-ignore lint/a11y/useSemanticElements: a chart band is an ARIA grouping of bars, not a form fieldset; role="group" with an aria-label is the correct semantic. */}
      <div
        aria-label={`${heading}${brushable ? ", brush to filter" : ""}`}
        className={["rr-x-chart__band", brushable ? "is-brushable" : ""].filter(Boolean).join(" ")}
        onPointerLeave={() => {
          setHovered(null);
        }}
        onClickCapture={event => {
          if (event.detail > 0 && suppressClick.current) event.stopPropagation();
          suppressClick.current = false;
        }}
        onPointerMove={onPointerMove}
        onPointerUp={event => endPointer(event, false)}
        onPointerCancel={event => endPointer(event, true)}
        role="group"
      >
        {buckets.map((bucket, i) => (
          <ChartBar
            ariaLabel={barLabels[i] ?? ""}
            brushable={brushable}
            count={bucket.count}
            hovered={hovered === i}
            inDrag={dragLo !== null && dragHi !== null && i >= dragLo && i <= dragHi}
            index={i}
            key={bucket.key}
            maxCount={maxCount}
            onBarClick={onBarClick}
            onPointerDown={onPointerDown}
            onPointerEnter={onPointerEnterBar}
            selected={selectedIndices.has(i)}
          />
        ))}
      </div>
      {/* Live read-out during a drag-brush (the tentative span). */}
      {dragSpanLabel ? (
        <div aria-live="polite" className="rr-x-chart__readout">
          {dragSpanLabel}
        </div>
      ) : null}
    </div>
  );
}

const RECORDS = { one: "record", other: "records" };

interface ChartBarProps {
  /** The bar's day and count, written once per series, zone and language by the chart. */
  ariaLabel: string;
  brushable: boolean;
  count: number;
  hovered: boolean;
  inDrag: boolean;
  index: number;
  maxCount: number;
  /** The chart's current click handler: it changes with the selection, so a click always reads the latest one. */
  onBarClick: (index: number) => void;
  onPointerDown: (index: number, event: PointerEvent) => void;
  onPointerEnter: (index: number) => void;
  selected: boolean;
}

/** Memoized: a hover or drag step redraws only the bars whose hover, drag or selection state changed. */
const ChartBar = memo(function ChartBar({
  ariaLabel,
  brushable,
  count,
  hovered,
  inDrag,
  index,
  maxCount,
  onBarClick,
  onPointerDown,
  onPointerEnter,
  selected,
}: ChartBarProps) {
  // Height by relative intensity over true totals. An empty bucket renders as a
  // faint baseline tick (a present, visible zero — never a gap).
  const ratio = maxCount > 0 ? count / maxCount : 0;
  const className = [
    "rr-x-chart__bar",
    count === 0 ? "is-empty" : "",
    selected ? "is-selected" : "",
    inDrag ? "is-dragging" : "",
    hovered ? "is-hovered" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const fill = (
    <span
      aria-hidden
      className="rr-x-chart__bar-fill"
      // The height percentage is a data-driven value, not a theme token; inline
      // style is the honest place for a per-bar measurement.
      style={{ height: `${ratio * 100}%` }}
    />
  );
  if (!brushable) {
    return (
      <span aria-label={ariaLabel} className={className} role="img" title={ariaLabel}>
        {fill}
      </span>
    );
  }
  return (
    <Button tone="link"
      aria-label={ariaLabel}
      aria-pressed={selected}
      className={className}
      onClick={() => onBarClick(index)}
      onPointerDown={event => onPointerDown(index, event)}
      onPointerEnter={() => onPointerEnter(index)}
      title={ariaLabel}
      type="button"
    >
      {fill}
    </Button>
  );
});
