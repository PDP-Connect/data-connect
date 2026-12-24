// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalRetention } from "@pdpp/display";
import type { AppAccessSource, EndingDisposition } from "../lib/ref-client.ts";

export const ENDING_CHOICE_NEEDED = "Choose what happens to the data it already has.";

/** The person's answer in a removal form, or null when they gave none. Nothing is chosen for them. */
export function endingDisposition(formData: FormData): EndingDisposition | null {
  const value = formData.get("pdpp_disposition");
  return value === "keep" || value === "delete" ? value : null;
}

/** What this app said about how long it keeps data, for the access in these sources that is still active. */
export function endingRetention(app: string, sources: readonly Pick<AppAccessSource, "in_force" | "retention_limits">[]): string[] {
  const limits = sources.filter((source) => source.in_force).flatMap((source) => source.retention_limits ?? [null]);
  return [...new Set((limits.length ? limits : [null]).map((limit) => approvalRetention(app, limit)))];
}
