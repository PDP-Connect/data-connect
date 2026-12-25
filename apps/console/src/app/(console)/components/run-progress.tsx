// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { ProgressBar } from "@/components/ask/progress-bar.tsx";
import { type RunProgress, runProgressSentence } from "../lib/run-progress.ts";

/** How far a running sync is: the numbers and, once its pace is known, the time left. */
export function RunProgressLine({ progress, language }: { progress: RunProgress; language?: string }) {
  return (
    <div className="rr-g-stack">
      <ProgressBar label="Sync progress" percent={(progress.count / progress.total) * 100} />
      <p>{runProgressSentence(progress, language)}</p>
    </div>
  );
}
