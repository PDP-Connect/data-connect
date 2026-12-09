// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readPersonDateSettings } from "../history/server-day.ts";

export async function readActivityClock() {
  const settings = await readPersonDateSettings();
  return { ...settings, now: Date.now() };
}

export type ActivityClock = Awaited<ReturnType<typeof readActivityClock>>;
