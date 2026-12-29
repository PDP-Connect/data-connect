"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { answerRequestedDeletions } from "../../lib/operator-runs.ts";

/** Reads the page again in every case, so the question on it is the present one. Returns a sentence only when the answer was not saved. */
export async function answerRequestedDeletionsAction(_previous: string | null, formData: FormData): Promise<string | null> {
  const connectionId = String(formData.get("connection_id") ?? "");
  const page = `/data-sources/${encodeURIComponent(connectionId)}`;
  await requireDashboardAccess(page);
  const answer = formData.get("answer");
  if (answer !== "remove" && answer !== "keep") {
    return "Choose “Remove them” or “Keep them”.";
  }
  try {
    const decisionId = String(formData.get("decision_id") ?? "");
    if (!decisionId || !(await answerRequestedDeletions(connectionId, answer, decisionId))) {
      return "The records changed. Check the numbers and answer again.";
    }
  } catch {
    return "We could not confirm your answer. If the question is still here, answer it again.";
  } finally {
    revalidatePath("/data-sources");
    revalidatePath(page);
  }
  return null;
}
