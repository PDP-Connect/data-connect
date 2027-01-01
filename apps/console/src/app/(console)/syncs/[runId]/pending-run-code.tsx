// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { rethrowControlFlow } from "../../lib/control-flow.ts";
import { getRunStatus, getRunTimeline } from "../../lib/ref-client.ts";
import {
  getCurrentRunAssistance,
  type CurrentRunAssistance,
  pendingCodeAssistance,
  serviceMessage,
} from "../../lib/run-assistance.ts";
import { RunInteractionForm } from "./interaction-form.tsx";
import { isRunHandleActive } from "./run-terminal-status.ts";

export function RunCodeEntry({ runId, assistance, preview = false, inNeedsRow = false }: {
  runId: string;
  assistance: CurrentRunAssistance;
  preview?: boolean;
  inNeedsRow?: boolean;
}) {
  return (
    <RunInteractionForm
      fields={assistance.fields}
      heading={false}
      inNeedsRow={inNeedsRow}
      interactionId={assistance.id}
      key={assistance.id}
      kind="otp"
      message={inNeedsRow ? serviceMessage(assistance) : assistance.message}
      preview={preview}
      runId={runId}
    />
  );
}

/** A summary is a hint to look up a run, not authority to display or answer a stale prompt. */
export async function PendingRunCode({ runId, connectionId, fallback, inNeedsRow }: {
  runId: string;
  connectionId: string;
  fallback: ReactNode;
  inNeedsRow?: boolean;
}) {
  let assistance: ReturnType<typeof pendingCodeAssistance>;
  try {
    const [status, timeline] = await Promise.all([getRunStatus(runId), getRunTimeline(runId, { newest: true, includeAssistance: true })]);
    if (!status || !timeline || timeline.terminal_status || !isRunHandleActive(status.status) ||
        status.connector_instance_id !== connectionId) return fallback;
    assistance = pendingCodeAssistance(getCurrentRunAssistance(timeline.assistance_events ?? timeline.events, false));
  } catch (error) {
    rethrowControlFlow(error);
    return fallback;
  }
  return assistance ? <RunCodeEntry runId={runId} assistance={assistance} inNeedsRow={inNeedsRow ?? false} /> : fallback;
}
