// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { navTrail } from "../components/navigation-trail.ts";

/** Every page under Settings has the same way back: "Settings / <page>". */
export function settingsTrail(page: string): { href?: string; label: string }[] {
  return navTrail("/settings", { label: page });
}
