// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Calendar-day math in a named IANA zone, for the Explore date chip and the over-time chart. It is the same
 * algorithm the server cuts its buckets with (`@pdpp/display/zone`), so a day is 23 or 25 hours where the
 * clocks change, a skipped date starts where the clocks jumped, and a bar and a chip never disagree.
 */

// biome-ignore lint/performance/noBarrelFile: the console's one import for day math.
export { firstDayStartingAtOrAfter, isRealCalendarDay, startOfNextZoneDayMs, startOfZoneDayMs, zoneDayOfMs, zoneRangeBoundMs } from "@pdpp/display/zone";
