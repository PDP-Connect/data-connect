"use server";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import { requireDashboardAccess } from "../lib/dashboard-access.ts";
import { saveEarlyFeature } from "../lib/ref-client.ts";
import { EARLY_FEATURE_KEYS, type EarlyFeature } from "../lib/early-feature-flags.ts";

export async function saveEarlyFeatureAction(feature: EarlyFeature, enabled: boolean) {
  await requireDashboardAccess("/settings");
  if (!EARLY_FEATURE_KEYS.includes(feature) || typeof enabled !== "boolean") {
    return { ok: false as const, message: "That early feature could not be changed." };
  }
  try {
    // The reference server checks the caller's actual admin session and CSRF.
    const flags = await saveEarlyFeature(feature, enabled);
    revalidatePath("/", "layout");
    return { ok: true as const, flags };
  } catch {
    return { ok: false as const, message: "Couldn’t save this setting. Check that you’re signed in as a server admin, then try again." };
  }
}
